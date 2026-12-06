/**
 * Node-RED Admin API client service
 */

import https from 'https';

import axios, { AxiosInstance, AxiosResponse, AxiosError } from 'axios';
import { v4 as uuidv4 } from 'uuid';

import {
  NodeRedFlow,
  NodeRedFlowSummary,
  NodeRedNode,
  NodeRedConfig,
  NodeRedNodeType,
  NodeRedSettings,
  NodeRedRuntimeInfo,
  NodeRedFlowStatus,
  NodeRedDeploymentOptions,
  NodeRedAPIError,
} from '../types/nodered.js';
import {
  resolveNodeRedAuthHeader,
  isNodeRedAdminAuthEnabled,
  validateNodeRedAuth,
  getTlsRejectUnauthorized,
  getNodeRedAuthScope,
} from '../utils/auth.js';
import { handleNodeRedError, NodeRedError } from '../utils/error-handling.js';

/** Node-RED's POST /nodes expects name and version as separate fields. */
function installRequestBody(
  moduleName: string,
  version?: string
): { module: string; version?: string } {
  return version ? { module: moduleName, version } : { module: moduleName };
}

function describeInstallError(error: unknown): string {
  const data = (error as { response?: { data?: { code?: string; message?: string } } })?.response
    ?.data;
  if (data?.message) {
    return data.code ? `${data.code}: ${data.message}` : data.message;
  }
  return error instanceof Error ? error.message : 'Unknown error';
}
import { CircuitBreaker, retryWithCircuitBreaker, type RetryOptions } from '../utils/retry.js';
import { describeErrorForLog } from '../utils/safe-log.js';

export interface NodeRedAPIConfig {
  baseURL: string;
  timeout: number;
  retries: number;
  headers?: Record<string, string>;
}

// Add new interfaces for module management
export interface NodeRedModule {
  name: string;
  version: string;
  description?: string;
  author?: string;
  keywords?: string[];
  repository?: string;
  downloads?: number;
  updated?: string;
}

export interface ModuleSearchResult {
  modules: NodeRedModule[];
  total: number;
  query: string;
}

export interface ModuleInstallResult {
  success: boolean;
  module: string;
  version?: string | undefined;
  message: string;
}

// Single path segment: alphanumeric, dash, underscore, dot only (no '/', no '..')
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
// Library-style path: same charset but slashes allowed as separators, no traversal
const SAFE_LIBRARY_PATH_RE = /^[A-Za-z0-9_./-]+$/;

type JsonObject = Record<string, unknown>;

const asObject = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;

/**
 * Node-RED's GET /flows returns one flat array: tabs, subflow definitions,
 * config nodes and every node, each node pointing at its tab or subflow
 * through `z`. Code that walks `flow.nodes` needs them grouped. This returns
 * the tabs and subflow definitions, each with `nodes` set to the entries whose
 * `z` is its id. A tab that already carries a `nodes` array is kept as is.
 */
export function groupFlowsWithNodes(entries: unknown): NodeRedFlow[] {
  if (!Array.isArray(entries)) return [];
  const byContainer = new Map<string, NodeRedNode[]>();
  for (const entry of entries) {
    const z = (entry as { z?: unknown })?.z;
    if (typeof z !== 'string') continue;
    const list = byContainer.get(z);
    if (list) list.push(entry as NodeRedNode);
    else byContainer.set(z, [entry as NodeRedNode]);
  }

  const containers: NodeRedFlow[] = [];
  for (const entry of entries as NodeRedFlow[]) {
    const isContainer =
      entry?.type === 'tab' ||
      entry?.type === 'subflow' ||
      (entry?.type === undefined && Array.isArray(entry?.nodes));
    if (!isContainer) continue;
    containers.push(
      Array.isArray(entry.nodes) ? entry : { ...entry, nodes: byContainer.get(entry.id) ?? [] }
    );
  }
  return containers;
}

/** Drop undefined values, so optional properties are omitted rather than set to undefined. */
function definedOnly<T extends object>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/**
 * The error for a 200 response whose body is not the JSON an endpoint
 * documents — typically a login page served by an auth redirect or proxy.
 * handleNodeRedError maps the "Node-RED returned HTML" wording to a 502.
 */
function unexpectedBody(body: unknown, what: string): Error {
  if (typeof body === 'string') {
    return new Error(
      `Node-RED returned HTML content instead of ${what}. Check authentication and endpoint configuration.`
    );
  }
  const kind = body === null ? 'null' : Array.isArray(body) ? 'array' : typeof body;
  return new Error(`Node-RED returned an unexpected ${kind} instead of ${what}`);
}

/**
 * Fail fast when the caller's `expected_rev` does not match the runtime's
 * current revision — same optimistic-concurrency model as two editor sessions.
 */
export function assertExpectedFlowRev(
  expectedRev: string,
  currentRev: string,
  context: string
): void {
  if (expectedRev === currentRev) return;
  throw new NodeRedError(
    `Flow revision conflict in ${context}: expected_rev '${expectedRev}' does not match current rev '${currentRev}'. The flows changed since you last read them — re-read flows (get the new rev), re-apply your change, and retry.`,
    409,
    409,
    { code: 'version_mismatch', expected_rev: expectedRev, current_rev: currentRev }
  );
}

/**
 * Replace one tab (or subflow definition) and its child nodes inside a flat
 * Admin API flows array. Other tabs, subflows, and global config nodes are
 * preserved. Throws if `flowId` is not present as a `tab` / `subflow` entry.
 *
 * Any existing node with `id === flowId` or `z === flowId` is removed first;
 * nodes omitted from `flowData.nodes` / `flowData.configs` are therefore deleted.
 */
export function replaceFlowTabInFlatFlows(
  flows: NodeRedNode[],
  flowId: string,
  flowData: Partial<NodeRedFlow>
): NodeRedNode[] {
  const existingTab = flows.find(node => node.id === flowId);
  if (!existingTab || (existingTab.type !== 'tab' && existingTab.type !== 'subflow')) {
    throw new Error(
      `Flow '${flowId}' not found. Re-fetch flows and confirm the tab id before retrying.`
    );
  }

  const tabNode: NodeRedNode = {
    ...existingTab,
    id: flowId,
    type: existingTab.type,
  };
  // Tab objects in the flat array must not carry nested nodes/configs.
  delete tabNode.nodes;
  delete tabNode.configs;
  delete tabNode.subflows;
  if (flowData.label !== undefined) tabNode.label = flowData.label;
  if (flowData.disabled !== undefined) tabNode.disabled = flowData.disabled;
  if (flowData.info !== undefined) tabNode.info = flowData.info;
  if (flowData.env !== undefined) tabNode.env = flowData.env;

  const { children, childIds } = collectFlowTabChildren(flowId, flowData);
  const kept = flows.filter(node => node.id !== flowId && node.z !== flowId);
  for (const node of kept) {
    if (childIds.has(node.id)) {
      throw new Error(
        `Node id '${node.id}' collides with an existing node outside this tab. Re-fetch flows and use a unique id.`
      );
    }
  }
  return [...kept, tabNode, ...children];
}

function assertFlowChildNode(
  entry: unknown,
  kind: 'node' | 'config',
  collection: 'nodes' | 'configs'
): NodeRedNode {
  if (!entry || typeof entry !== 'object') {
    throw new Error(`Every entry in flowData.${collection} must be a node object`);
  }
  const node = entry as NodeRedNode;
  if (typeof node.id !== 'string' || node.id.length === 0) {
    throw new Error(`Every ${kind} in flowData.${collection} needs a non-empty string id`);
  }
  if (typeof node.type !== 'string' || node.type.length === 0) {
    throw new Error(
      `${kind === 'config' ? 'Config' : 'Node'} '${node.id}' in flowData.${collection} needs a non-empty string type`
    );
  }
  return node;
}

function collectFlowTabChildren(
  flowId: string,
  flowData: Partial<NodeRedFlow>
): { children: NodeRedNode[]; childIds: Set<string> } {
  const children: NodeRedNode[] = [];
  const childIds = new Set<string>();
  const pushChild = (node: NodeRedNode, kind: 'node' | 'config'): void => {
    if (node.id === flowId) {
      throw new Error(
        `${kind === 'config' ? 'Config' : 'Node'} id '${node.id}' collides with the tab/subflow id`
      );
    }
    if (childIds.has(node.id)) {
      throw new Error(`Duplicate id in flowData: ${node.id}`);
    }
    childIds.add(node.id);
    children.push({ ...node, z: flowId });
  };

  for (const entry of flowData.nodes ?? []) {
    pushChild({ ...assertFlowChildNode(entry, 'node', 'nodes') }, 'node');
  }
  for (const entry of flowData.configs ?? []) {
    pushChild({ ...assertFlowChildNode(entry, 'config', 'configs') }, 'config');
  }
  return { children, childIds };
}

/**
 * Build lightweight flow summaries from a flat Admin API flows array (the
 * same snapshot returned by {@link NodeRedAPIClient.getFlowsWithRev}).
 */
export function summarizeFlatFlows(
  flows: NodeRedNode[],
  types: string[] = ['tab', 'subflow'],
  flowStatus: NodeRedFlowStatus | null = null
): NodeRedFlowSummary[] {
  const typeSet = new Set(types);
  const containers = flows.filter(flow => typeof flow?.type === 'string' && typeSet.has(flow.type));

  return containers.map(flow => {
    const status = flowStatus?.flows?.find(f => f.id === flow.id);
    const nodeCount = flows.filter(
      n => n.z === flow.id && n.type !== 'tab' && n.type !== 'subflow' && n.type !== 'group'
    ).length;

    const summary: NodeRedFlowSummary = {
      id: flow.id,
      disabled: Boolean(flow.disabled),
      status: flow.disabled ? 'inactive' : status?.state === 'stop' ? 'inactive' : 'active',
    };

    const label = typeof flow.label === 'string' ? flow.label.trim() : '';
    if (label) summary.label = label;
    // Subflow definitions commonly use `name` instead of `label`.
    else if (typeof flow.name === 'string' && flow.name.trim()) summary.label = flow.name.trim();

    const info = typeof flow.info === 'string' ? flow.info.trim() : '';
    if (info) summary.info = info;

    if (nodeCount > 0) summary.nodeCount = nodeCount;

    return summary;
  });
}

/**
 * Well-known workspace (non-config) node types. Without the Node-RED type
 * registry we cannot ask `nodeDef.defaults`/`category === 'config'`, so these
 * plus the presence of wires identify flow nodes.
 */
const WELL_KNOWN_FLOW_NODE_TYPES = new Set([
  'inject',
  'debug',
  'function',
  'change',
  'switch',
  'range',
  'template',
  'delay',
  'trigger',
  'exec',
  'comment',
  'complete',
  'catch',
  'status',
  'link in',
  'link out',
  'link call',
  'join',
  'split',
  'sort',
  'batch',
  'rbe',
  'json',
  'xml',
  'yaml',
  'html',
  'csv',
  'file',
  'file in',
  'http in',
  'http response',
  'http request',
  'mqtt in',
  'mqtt out',
  'websocket in',
  'websocket out',
  'tcp in',
  'tcp out',
  'tcp request',
  'udp in',
  'udp out',
]);

/**
 * Heuristic for config-node entries when the type registry is unavailable.
 * Config nodes have no wires; groups, junctions, subflow instances and
 * well-known workspace types (inject, comment, …) are never configs.
 * Canvas x/y alone does not disqualify a config (some exports include them).
 */
export function isLikelyConfigNode(node: NodeRedNode): boolean {
  const type = node?.type;
  if (typeof type !== 'string' || type.length === 0) return false;
  if (type === 'group' || type === 'junction' || type === 'tab' || type === 'subflow') {
    return false;
  }
  if (type.startsWith('subflow:')) return false;
  if (WELL_KNOWN_FLOW_NODE_TYPES.has(type)) return false;
  if (Array.isArray(node.wires)) return false;
  return true;
}

/**
 * Structural wire checks for a deploy_nodes batch against known ids from the
 * same flows snapshot used for the merge / rev check.
 */
export function assertDeployNodesWiresValid(
  nodes: NodeRedNode[],
  knownNodeIds: Iterable<string>
): void {
  const batchIds = new Set<string>();
  const errors: string[] = [];
  for (const [i, node] of nodes.entries()) {
    const id = typeof node?.id === 'string' ? node.id : '';
    const label = id ? `Node "${id}"` : `Node[${i}]`;
    if (!id) errors.push(`${label}: missing required field "id"`);
    if (!node?.type) errors.push(`${label}: missing required field "type"`);
    if (id) {
      if (batchIds.has(id)) errors.push(`Duplicate node ID: "${id}"`);
      else batchIds.add(id);
    }
  }
  const resolvable = new Set<string>([...knownNodeIds, ...batchIds]);
  for (const [i, node] of nodes.entries()) {
    const id = typeof node?.id === 'string' ? node.id : '';
    const label = id ? `Node "${id}"` : `Node[${i}]`;
    if (!Array.isArray(node?.wires)) continue;
    for (const group of node.wires as unknown[]) {
      if (!Array.isArray(group)) {
        errors.push(`${label}: wires must be an array of arrays`);
        continue;
      }
      for (const target of group as unknown[]) {
        if (typeof target !== 'string') {
          errors.push(`${label}: wire target must be a string`);
          continue;
        }
        if (!resolvable.has(target)) {
          errors.push(`${label}: wire references unknown node "${target}"`);
        }
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(`Validation failed:\n${errors.map(e => `- ${e}`).join('\n')}`);
  }
}

/**
 * Reconstruct a nested tab/subflow object (GET /flow/:id shape) from a flat
 * Admin API flows array so callers can pair it with the matching `rev` from
 * the same {@link NodeRedAPIClient.getFlowsWithRev} snapshot.
 *
 * Children keep their `z` (Node-RED's single-flow response does too). Flow-scoped
 * config nodes go in `configs`; ordinary nodes (including groups) go in `nodes`.
 * Subflow definition fields such as `in` / `out` / `name` are preserved.
 */
export function extractFlowFromFlatFlows(flows: NodeRedNode[], flowId: string): NodeRedFlow {
  const tab = flows.find(node => node.id === flowId);
  if (!tab || (tab.type !== 'tab' && tab.type !== 'subflow')) {
    throw new Error(
      `Flow '${flowId}' not found. Re-fetch flows and confirm the tab id before retrying.`
    );
  }

  const children = flows.filter(node => node.z === flowId);
  const nodes: NodeRedNode[] = [];
  const configs: NodeRedConfig[] = [];
  for (const child of children) {
    // Preserve z so a get_flow → deploy_nodes round-trip cannot orphan nodes.
    const copy: NodeRedNode = { ...child };
    if (isLikelyConfigNode(copy)) {
      configs.push(copy);
    } else {
      nodes.push(copy);
    }
  }

  const flow: NodeRedFlow = {
    id: flowId,
    type: tab.type,
    nodes,
  };
  if (configs.length > 0) flow.configs = configs;
  if (tab.label !== undefined) flow.label = tab.label;
  if (tab.disabled !== undefined) flow.disabled = Boolean(tab.disabled);
  if (tab.info !== undefined) flow.info = tab.info;
  if (tab.env !== undefined) flow.env = tab.env;

  // Preserve subflow definition fields from the flat tab entry.
  for (const key of ['name', 'category', 'in', 'out', 'meta', 'color'] as const) {
    if (tab[key] !== undefined) {
      (flow as NodeRedFlow & Record<string, unknown>)[key] = tab[key];
    }
  }
  if (flow.label === undefined && typeof tab.name === 'string' && tab.name.trim().length > 0) {
    flow.label = tab.name;
  }
  return flow;
}

// Containers rather than node instances. A subflow *instance* (`subflow:<id>`)
// is an ordinary node and is counted; only the subflow definition is skipped.
const CONTAINER_TYPES = new Set(['tab', 'subflow', 'group']);

/**
 * Per-node-type instance counts, which /diagnostics does not report.
 *
 * GET /flows (API v1, which this client uses) returns one flat array in which
 * tabs, subflow definitions, groups, config nodes and ordinary nodes are all
 * siblings, so each entry is tallied by its own `type`.
 */
function countNodeTypes(flows: unknown[]): NodeRedRuntimeInfo['nodes'] {
  const counts: NodeRedRuntimeInfo['nodes'] = {};
  for (const entry of flows) {
    const type = asString(asObject(entry)?.type);
    if (!type || CONTAINER_TYPES.has(type)) continue;
    counts[type] = { count: (counts[type]?.count ?? 0) + 1 };
  }
  return counts;
}

/**
 * /diagnostics reports `nodejs.memoryUsage` straight from process.memoryUsage(),
 * so the keys and byte units already match the contract; this narrows it to the
 * four documented fields and tolerates the value being absent entirely (the
 * /settings fallback cannot measure memory).
 */
function toMemoryUsage(usage: JsonObject | undefined): NodeRedRuntimeInfo['memory'] {
  const read = (key: string): number => asNumber(usage?.[key]) ?? 0;
  return {
    rss: read('rss'),
    heapTotal: read('heapTotal'),
    heapUsed: read('heapUsed'),
    external: read('external'),
  };
}

/** Numeric entries only, so a non-number cannot reach `Record<string, number>`. */
function numericEntries(value: unknown): Record<string, number> | undefined {
  const source = asObject(value);
  if (!source) return undefined;
  const result: Record<string, number> = {};
  for (const [key, entry] of Object.entries(source)) {
    const n = asNumber(entry);
    if (n !== undefined) result[key] = n;
  }
  return result;
}

/**
 * The report's `nodejs`, `os` and `runtime.flows` blocks, narrowed to the
 * documented fields with each value type-checked — the same treatment
 * toMemoryUsage gives memory — so a future Node-RED adding fields (its
 * commented-out "admin" scope would add hostname, cpus and network
 * interfaces) or changing a type cannot pass through to clients unchecked.
 */
function toNodejsInfo(value: unknown): NodeRedRuntimeInfo['nodejs'] {
  const nodejs = asObject(value);
  if (!nodejs) return undefined;
  return definedOnly({
    version: asString(nodejs.version),
    arch: asString(nodejs.arch),
    platform: asString(nodejs.platform),
    memoryUsage: numericEntries(nodejs.memoryUsage),
  });
}

function toOsInfo(value: unknown): NodeRedRuntimeInfo['os'] {
  const os = asObject(value);
  if (!os) return undefined;
  const loadavg = Array.isArray(os.loadavg) ? os.loadavg.map(asNumber) : undefined;
  return definedOnly({
    type: asString(os.type),
    release: asString(os.release),
    version: asString(os.version),
    arch: asString(os.arch),
    platform: asString(os.platform),
    totalmem: asNumber(os.totalmem),
    freemem: asNumber(os.freemem),
    uptime: asNumber(os.uptime),
    loadavg: loadavg?.every(n => n !== undefined) ? loadavg : undefined,
    // Node-RED reports a boolean, or the container kind ('docker', 'kubepod', 'lxc').
    containerised: asBoolean(os.containerised) ?? asString(os.containerised),
    wsl: asBoolean(os.wsl),
  });
}

function toFlowsState(value: unknown): NodeRedRuntimeInfo['flows'] {
  const flows = asObject(value);
  if (!flows) return undefined;
  return definedOnly({ state: asString(flows.state), started: asBoolean(flows.started) });
}

/** A usable flow file name: /diagnostics writes 'UNSET' rather than omitting a setting. */
function toFlowFile(value: unknown): string | undefined {
  const flowFile = asString(value);
  return flowFile && flowFile !== 'UNSET' ? flowFile : undefined;
}

/** /diagnostics reports module -> version string; the contract is module -> { version }. */
function toModuleVersions(value: unknown): NodeRedRuntimeInfo['modules'] {
  const modules: NodeRedRuntimeInfo['modules'] = {};
  for (const [name, version] of Object.entries(asObject(value) ?? {})) {
    if (typeof version === 'string') modules[name] = { version };
  }
  return modules;
}

/**
 * The reduced runtime info GET /settings can supply when diagnostics are
 * unavailable: no modules or memory, so `source` marks them as unmeasured.
 */
function runtimeInfoFromSettings(
  settings: unknown,
  nodes: NodeRedRuntimeInfo['nodes']
): NodeRedRuntimeInfo {
  const fallback = asObject(settings);
  if (!fallback) throw unexpectedBody(settings, 'settings data');
  return {
    source: 'settings',
    version: asString(fallback.version) ?? 'unknown',
    nodes,
    modules: {},
    memory: toMemoryUsage(undefined),
    ...definedOnly({ flowFile: toFlowFile(fallback.flowFile) }),
  };
}

/** Map a GET /diagnostics report onto NodeRedRuntimeInfo. */
function runtimeInfoFromDiagnostics(
  report: unknown,
  nodes: NodeRedRuntimeInfo['nodes']
): NodeRedRuntimeInfo {
  const diagnostics = asObject(report);
  if (!diagnostics) throw unexpectedBody(report, 'diagnostics data');
  const runtime = asObject(diagnostics.runtime) ?? {};
  const nodejs = asObject(diagnostics.nodejs);

  return {
    source: 'diagnostics',
    version: asString(runtime.version) ?? 'unknown',
    nodes,
    modules: toModuleVersions(runtime.modules),
    memory: toMemoryUsage(asObject(nodejs?.memoryUsage)),
    ...definedOnly({
      flowFile: toFlowFile(asObject(runtime.settings)?.flowFile),
      isStarted: asBoolean(runtime.isStarted),
      flows: toFlowsState(runtime.flows),
      nodejs: toNodejsInfo(nodejs),
      os: toOsInfo(diagnostics.os),
    }),
  };
}

/**
 * Build NodeRedRuntimeInfo from the /diagnostics report, or — when the report
 * is unavailable (null) — from GET /settings. Kept pure so healthCheck() can
 * reuse the flows and settings it already fetched instead of requesting them a
 * second time through getRuntimeInfo().
 *
 * Every input is an unchecked response body, so each is validated before it
 * is mapped: a login page served with HTTP 200 must fail like getFlows() does,
 * not map to a plausible empty result.
 */
function buildRuntimeInfo(report: unknown, flows: unknown, settings: unknown): NodeRedRuntimeInfo {
  if (!Array.isArray(flows)) throw unexpectedBody(flows, 'flow data');
  const nodes = countNodeTypes(flows);
  return report === null
    ? runtimeInfoFromSettings(settings, nodes)
    : runtimeInfoFromDiagnostics(report, nodes);
}

export class NodeRedAPIClient {
  private client: AxiosInstance;
  private config: NodeRedAPIConfig;
  private circuitBreaker: CircuitBreaker;
  private retryOptions: RetryOptions;
  // True when this instance was constructed with an explicit Authorization
  // header (e.g. per-tenant credentials from callToolPublic's OAuth path) —
  // in that case the global-env auth resolver must never overwrite it.
  private hasExplicitAuthOverride: boolean;

  constructor(config: Partial<NodeRedAPIConfig> = {}) {
    this.config = {
      baseURL: process.env.NODERED_URL || 'http://localhost:1880',
      timeout: parseInt(process.env.NODERED_TIMEOUT || '5000'),
      retries: parseInt(process.env.NODERED_RETRIES || '3'),
      ...config,
    };
    this.hasExplicitAuthOverride = Boolean(this.config.headers?.Authorization);

    // Initialize circuit breaker
    this.circuitBreaker = new CircuitBreaker({
      failureThreshold: 5,
      successThreshold: 2,
      timeout: 60000, // 1 minute
      onStateChange: state => {
        console.error(`Node-RED API Circuit Breaker state changed to: ${state}`);
      },
    });

    // Configure retry options
    this.retryOptions = {
      maxRetries: this.config.retries,
      initialDelay: 1000,
      maxDelay: 10000,
      backoffMultiplier: 2,
      timeout: this.config.timeout,
      shouldRetry: (error: Error) => {
        // Don't retry on 4xx errors (except 429 rate limit)
        if (axios.isAxiosError(error) && error.response) {
          const status = error.response.status;
          if (status >= 400 && status < 500 && status !== 429) {
            return false;
          }
        }
        return true;
      },
      onRetry: (error, attempt, delay) => {
        console.warn(
          `Node-RED API request failed (attempt ${attempt}), retrying in ${delay}ms:`,
          error.message
        );
      },
    };

    this.client = axios.create({
      baseURL: this.config.baseURL,
      timeout: this.config.timeout,
      httpsAgent: new https.Agent({ rejectUnauthorized: getTlsRejectUnauthorized() }),
      headers: {
        'Content-Type': 'application/json',
        // Some admin endpoints (notably GET /nodes) serve the editor's HTML
        // bundle unless the request explicitly accepts JSON — without this
        // they return text/html and break JSON parsing.
        Accept: 'application/json',
        ...this.config.headers,
      },
    });

    this.setupInterceptors();
  }

  /**
   * Reject path segments that could redirect the request outside the intended
   * resource (traversal, absolute paths, protocol-relative, or arbitrary chars).
   */
  private assertSafeSegment(value: string, paramName: string): string {
    if (!value || !SAFE_SEGMENT_RE.test(value) || value.includes('..')) {
      throw new Error(`Invalid ${paramName}: ${value}`);
    }
    return value;
  }

  /**
   * Same as assertSafeSegment but allows '/' for hierarchical library paths.
   */
  private assertSafeLibraryPath(value: string, paramName: string): string {
    if (
      !value ||
      !SAFE_LIBRARY_PATH_RE.test(value) ||
      value.includes('..') ||
      value.startsWith('/')
    ) {
      throw new Error(`Invalid ${paramName}: ${value}`);
    }
    return value;
  }

  /**
   * Validate that response contains JSON, not HTML
   */
  private validateJsonResponse(response: any, endpoint: string): void {
    const contentType = response.headers['content-type'] || '';
    const data = response.data;

    // Check if content-type indicates HTML
    if (contentType.includes('text/html')) {
      throw new Error(
        `Node-RED returned HTML instead of JSON for ${endpoint}. This usually indicates an authentication redirect or wrong endpoint. Content-Type: ${contentType}`
      );
    }

    // Check if data looks like HTML (starts with common HTML indicators)
    if (
      typeof data === 'string' &&
      (data.trim().startsWith('<!DOCTYPE') ||
        data.trim().startsWith('<html') ||
        data.trim().startsWith('Node-RED') ||
        data.includes('<title>'))
    ) {
      const preview = data.length > 100 ? `${data.substring(0, 100)}...` : data;
      throw new Error(
        `Node-RED returned HTML content instead of JSON for ${endpoint}. This usually indicates an authentication issue or wrong endpoint. Response preview: ${preview}`
      );
    }
  }

  /**
   * Setup axios interceptors for retries and error handling
   */
  private setupInterceptors(): void {
    this.client.interceptors.request.use(
      async config => {
        if (!this.hasExplicitAuthOverride) {
          Object.assign(config.headers, await resolveNodeRedAuthHeader());
        }
        return config;
      },
      error => Promise.reject(error)
    );

    // Response interceptor for validation and retry logic
    this.client.interceptors.response.use(
      response => {
        // Skip validation for root endpoint (which returns HTML by design)
        if (!response.config.url?.endsWith('/')) {
          try {
            this.validateJsonResponse(response, response.config.url || 'unknown');
          } catch (validationError: any) {
            // Silent validation warning to avoid stdio interference
            // For HTML responses on API endpoints, we'll retry once more
            const config = response.config as any;
            if (config._htmlRetryCount < 1) {
              config._htmlRetryCount = (config._htmlRetryCount || 0) + 1;
              // Small delay before retry
              setTimeout(() => {}, 500);
              return this.client(response.config);
            } else {
              // If we still get HTML after retry, throw the validation error
              throw validationError;
            }
          }
        }
        return response;
      },
      async error => {
        const config = error.config;

        if (
          error.response?.status === 401 &&
          !config._authRetry &&
          !this.hasExplicitAuthOverride &&
          (validateNodeRedAuth().type === 'bearer' || isNodeRedAdminAuthEnabled())
        ) {
          config._authRetry = true;
          // Force a fresh token now; the request interceptor will also call
          // resolveNodeRedAuthHeader() on the retry below, but that's a cache
          // hit against what we just fetched, not a second network call.
          await resolveNodeRedAuthHeader(true);
          return this.client(config);
        }

        if (!config._retry && config._retryCount < this.config.retries) {
          config._retry = true;
          config._retryCount = (config._retryCount || 0) + 1;

          // Exponential backoff
          const delay = Math.pow(2, config._retryCount) * 1000;
          await new Promise(resolve => setTimeout(resolve, delay));

          return this.client(config);
        }

        return Promise.reject(error);
      }
    );
  }

  /**
   * Wrapper for API calls with circuit breaker and retry logic
   */
  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    return retryWithCircuitBreaker(operation, this.circuitBreaker, this.retryOptions);
  }

  /**
   * Get circuit breaker stats
   */
  getCircuitBreakerStats() {
    return this.circuitBreaker.getStats();
  }

  /**
   * Reset circuit breaker
   */
  resetCircuitBreaker(): void {
    this.circuitBreaker.reset();
  }

  /**
   * Generate unique flow ID
   */
  private generateUniqueFlowId(): string {
    return uuidv4().replace(/-/g, '').substring(0, 16);
  }

  /**
   * Generate unique node ID
   */
  private generateUniqueNodeId(): string {
    return uuidv4().replace(/-/g, '').substring(0, 12);
  }

  /**
   * Ensure all nodes in a flow have unique IDs
   */
  private ensureUniqueNodeIds(flowData: Partial<NodeRedFlow>): Partial<NodeRedFlow> {
    const updatedFlow = { ...flowData };

    if (updatedFlow.nodes && Array.isArray(updatedFlow.nodes)) {
      updatedFlow.nodes = updatedFlow.nodes.map(node => ({
        ...node,
        id: node.id || this.generateUniqueNodeId(),
      }));
    }

    return updatedFlow;
  }

  getCommsWsUrl(): string {
    return `${this.config.baseURL
      .replace(/^https:\/\//, 'wss://')
      .replace(/^http:\/\//, 'ws://')
      .replace(/\/$/, '')}/comms`;
  }

  /**
   * Test connection to Node-RED
   */
  async testConnection(): Promise<boolean> {
    try {
      await this.client.get('/');
      return true;
    } catch (error) {
      console.error(`Node-RED connection test failed: ${describeErrorForLog(error)}`);
      return false;
    }
  }

  // === Flow Management ===
  /**
   * Get all flows
   */ async getFlows(): Promise<NodeRedFlow[]> {
    try {
      const response = await this.client.get('/flows');

      // Additional validation for the flows response
      if (!Array.isArray(response.data)) {
        if (typeof response.data === 'string' && response.data.includes('Node-RED')) {
          throw unexpectedBody(response.data, 'flow data');
        }
      }

      return response.data;
    } catch (error) {
      handleNodeRedError(error, 'getFlows');
    }
  }

  /**
   * Get tabs and subflow definitions with their nodes attached, built from
   * the flat GET /flows list (see groupFlowsWithNodes).
   */
  async getFlowsWithNodes(): Promise<NodeRedFlow[]> {
    return groupFlowsWithNodes(await this.getFlows());
  }

  /**
   * Get lightweight flow summaries (without node details for token efficiency)
   * Only returns specified flow types, filtering out system flows and config nodes
   * @param types - Array of flow types to include (default: ['tab', 'subflow'])
   */
  async getFlowSummaries(types: string[] = ['tab', 'subflow']): Promise<NodeRedFlowSummary[]> {
    try {
      const [fullFlows, flowStatus] = await Promise.all([
        this.getFlows(),
        this.getFlowStatus().catch(() => null), // Graceful fallback if flow status not available
      ]);
      // GET /flows is flat, so count each tab's nodes through their `z`.
      const nodesPerContainer = new Map<string, number>();
      for (const entry of fullFlows as { z?: unknown }[]) {
        if (typeof entry?.z === 'string') {
          nodesPerContainer.set(entry.z, (nodesPerContainer.get(entry.z) ?? 0) + 1);
        }
      }
      // Filter flows based on requested types
      const userFlows = fullFlows.filter(flow => {
        // Determine the flow type (tab, subflow, or config node type)
        const hasNodes = Array.isArray(flow.nodes);
        const flowType = flow.type || (hasNodes ? 'tab' : 'unknown');

        // Check if this flow type is in the requested types
        const isRequestedType = types.includes(flowType);

        // Exclude config nodes unless specifically requested
        const isConfigNode = !hasNodes && flow.type && !['tab', 'subflow'].includes(flow.type);
        const shouldExcludeConfig = isConfigNode && flow.type && !types.includes(flow.type);

        // Include flows that match requested types and have nodes (or are specifically config types if requested)
        return isRequestedType && !shouldExcludeConfig && (hasNodes || types.includes(flowType));
      });

      return userFlows.map(flow => {
        const status = flowStatus?.flows?.find(f => f.id === flow.id);

        // Build summary object with only meaningful properties
        const summary: NodeRedFlowSummary = {
          id: flow.id,
          disabled: flow.disabled || false,
          status: flow.disabled ? 'inactive' : status?.state === 'stop' ? 'inactive' : 'active',
        };

        // Only add label if it exists and is not empty
        if (flow.label?.trim()) {
          summary.label = flow.label;
        }

        // Only add info if it exists and is not empty
        if (flow.info?.trim()) {
          summary.info = flow.info;
        }

        // Only add nodeCount if it's meaningful (> 0)
        const nodeCount = flow.nodes?.length || nodesPerContainer.get(flow.id) || 0;
        if (nodeCount > 0) {
          summary.nodeCount = nodeCount;
        }

        return summary;
      });
    } catch (error) {
      handleNodeRedError(error, 'getFlowSummaries');
    }
  }

  /**
   * Get specific flow by ID
   */
  async getFlow(flowId: string): Promise<NodeRedFlow> {
    try {
      this.assertSafeSegment(flowId, 'flowId');
      const response = await this.client.get(`/flow/${flowId}`);
      return response.data;
    } catch (error) {
      handleNodeRedError(error, `getFlow(${flowId})`);
    }
  }

  /**
   * Create new flow with automatic unique ID generation
   */
  async createFlow(flowData: Partial<NodeRedFlow>): Promise<NodeRedFlow> {
    try {
      // Ensure the flow has a unique ID
      const flowToCreate = {
        ...flowData,
        id: flowData.id || this.generateUniqueFlowId(),
        type: flowData.type || 'tab',
      };

      // Ensure all nodes have unique IDs
      const flowWithUniqueIds = this.ensureUniqueNodeIds(flowToCreate);

      const response = await this.client.post('/flow', flowWithUniqueIds);
      return response.data;
    } catch (error) {
      handleNodeRedError(error, 'createFlow');
    }
  }

  /**
   * Update existing flow
   */
  async updateFlow(flowId: string, flowData: Partial<NodeRedFlow>): Promise<NodeRedFlow> {
    try {
      this.assertSafeSegment(flowId, 'flowId');
      const response = await this.client.put(`/flow/${flowId}`, flowData);
      return response.data;
    } catch (error) {
      handleNodeRedError(error, `updateFlow(${flowId})`);
    }
  }

  /**
   * Get the full flow config plus the `rev` needed for a safe conditional
   * deploy (Node-RED's v2 admin API only returns `rev` when this header is
   * sent).
   */
  async getFlowsWithRev(): Promise<{ rev: string; flows: NodeRedNode[] }> {
    try {
      const response = await this.client.get('/flows', {
        headers: { 'Node-RED-API-Version': 'v2' },
      });
      const data = response.data;
      if (
        !data ||
        typeof data !== 'object' ||
        typeof data.rev !== 'string' ||
        !Array.isArray(data.flows)
      ) {
        throw unexpectedBody(data, 'v2 flow data');
      }
      return { rev: data.rev, flows: data.flows };
    } catch (error) {
      handleNodeRedError(error, 'getFlowsWithRev');
    }
  }

  /**
   * Add or update specific nodes and deploy ONLY those nodes — the same
   * mechanism as the editor's "Modified Nodes" button. Every node not in
   * `nodes` (by `id`) is left completely untouched and does not restart,
   * unlike `updateFlow`/`enableFlow`/`disableFlow`/`deleteFlow`, which replace
   * (and therefore restart) an entire tab via `PUT /flow/:id`.
   *
   * Safe to use even on a tab with long-lived connections (for example an MQTT
   * client or WebSocket node), since nothing outside `nodes` is redeployed.
   *
   * Optimistic concurrency: pass the `rev` previously returned by
   * {@link getFlowsWithRev} / `get_flows` / `get_flow` as `expectedRev`. The
   * current flows are still fetched to build the merge, but the POST uses the
   * caller's `expectedRev` (never the freshly fetched rev). A mismatch fails
   * fast with HTTP 409 semantics before posting; a race after the check still
   * yields Node-RED's 409 `version_mismatch`.
   */
  async deployModifiedNodes(
    nodes: NodeRedNode[],
    expectedRev: string,
    options?: {
      credentials?: Record<string, unknown>;
      validate?: boolean;
    }
  ): Promise<{ rev: string }> {
    if (typeof expectedRev !== 'string' || expectedRev.length === 0) {
      throw new Error('expectedRev is required (non-empty string from get_flows / get_flow)');
    }
    // One snapshot for rev check, optional validate, and the replace merge.
    const { rev: currentRev, flows } = await this.getFlowsWithRev();
    assertExpectedFlowRev(expectedRev, currentRev, 'deployModifiedNodes');

    if (options?.validate) {
      assertDeployNodesWiresValid(
        nodes,
        flows.map(n => n.id)
      );
    }

    const tabIds = new Set(
      flows.filter(n => n.type === 'tab' || n.type === 'subflow').map(n => n.id)
    );
    const byId = new Map(flows.map(node => [node.id, node]));
    for (const node of nodes) {
      if (node.type === 'tab' || node.type === 'subflow') {
        throw new Error(
          `Refusing to deploy type '${node.type}' via deploy_nodes (id='${node.id}'). Use deploy_flow to create or replace a tab/subflow.`
        );
      }
      const existing = byId.get(node.id);
      if (existing && (existing.type === 'tab' || existing.type === 'subflow')) {
        throw new Error(
          `Refusing to overwrite tab/subflow id '${node.id}' via deploy_nodes. Use deploy_flow to replace a tab.`
        );
      }
      // Add-or-replace: payload fields win; inherit z only when the key is omitted.
      const replaced: NodeRedNode = { ...node };
      if (!('z' in node)) {
        if (typeof existing?.z === 'string') {
          replaced.z = existing.z;
        } else {
          delete replaced.z;
        }
      } else if (typeof node.z !== 'string') {
        throw new Error(`Node '${node.id}' has an invalid z (expected a tab/subflow id string)`);
      } else {
        replaced.z = node.z;
      }
      const z = replaced.z;
      const hasZ = typeof z === 'string' && z.length > 0;
      if (hasZ) {
        if (!tabIds.has(z)) {
          throw new Error(
            `Node '${replaced.id}' has z='${z}' which does not match any existing tab or subflow. Re-fetch flows and set z to a valid tab/subflow id.`
          );
        }
      } else {
        // Missing or empty z: only global config nodes may omit z.
        if (!isLikelyConfigNode(replaced)) {
          throw new Error(
            `Node '${replaced.id}' needs a non-empty z matching an existing tab or subflow`
          );
        }
        if (replaced.z === '') {
          delete replaced.z;
        }
      }
      byId.set(replaced.id, replaced);
    }
    return this.deployFlowsWithRev({
      type: 'nodes',
      rev: expectedRev,
      flows: Array.from(byId.values()),
      ...(options?.credentials !== undefined ? { credentials: options.credentials } : {}),
    });
  }

  /**
   * Replace one tab (and its child nodes) in the flat flow config and deploy
   * with Admin API v2 revision checking — safer than {@link updateFlow}, which
   * uses `PUT /flow/:id` with no `rev` check.
   *
   * Nodes that belong to the tab (`z === flowId`) but are omitted from
   * `flowData.nodes` / `flowData.configs` are removed. Other tabs, subflows,
   * and global config nodes are left untouched.
   *
   * Optimistic concurrency: `options.expectedRev` must be the rev from the
   * prior read. The merge uses a fresh GET, but the POST `rev` is always the
   * caller's `expectedRev`.
   */
  async deployFlow(
    flowId: string,
    flowData: Partial<NodeRedFlow>,
    options: {
      expectedRev: string;
      type?: 'flows' | 'nodes';
      credentials?: Record<string, unknown>;
    }
  ): Promise<{ rev: string }> {
    this.assertSafeSegment(flowId, 'flowId');
    if (typeof options?.expectedRev !== 'string' || options.expectedRev.length === 0) {
      throw new Error('expectedRev is required (non-empty string from get_flows / get_flow)');
    }
    const { rev: currentRev, flows } = await this.getFlowsWithRev();
    assertExpectedFlowRev(options.expectedRev, currentRev, 'deployFlow');
    const merged = replaceFlowTabInFlatFlows(flows, flowId, flowData);
    return this.deployFlowsWithRev({
      type: options.type ?? 'flows',
      rev: options.expectedRev,
      flows: merged,
      ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
    });
  }

  /**
   * Delete flow
   */
  async deleteFlow(flowId: string): Promise<void> {
    try {
      this.assertSafeSegment(flowId, 'flowId');
      await this.client.delete(`/flow/${flowId}`);
    } catch (error) {
      handleNodeRedError(error, `deleteFlow(${flowId})`);
    }
  }

  /**
   * Deploy flows.
   *
   * Node-RED's admin API requires a JSON body on POST /flows for every
   * deployment type except `reload` (which re-reads the flow configuration
   * from storage instead of using the request body). The body must also be
   * valid strict JSON — Node-RED's body-parser rejects the bare `null` this
   * method used to send with a 400 before the route handler even runs. For
   * non-reload types the body is the complete flow configuration to deploy
   * (the flat array GET /flows returns).
   */
  async deployFlows(options: NodeRedDeploymentOptions = { type: 'full' }): Promise<void> {
    try {
      if (options.type !== 'reload' && !Array.isArray(options.flows)) {
        throw new Error(
          `deployFlows: options.flows (the complete flow configuration from GET /flows) is required for deployment type "${options.type}" — only "reload" deploys without a body`
        );
      }
      await this.client.post('/flows', options.type === 'reload' ? {} : options.flows, {
        headers: {
          'Node-RED-Deployment-Type': options.type,
        },
      });
    } catch (error) {
      handleNodeRedError(error, 'deployFlows');
    }
  }

  /** Deploy an explicit configuration with Admin API v2 revision checking. */
  async deployFlowsWithRev(options: {
    type: 'flows' | 'nodes';
    flows: NodeRedNode[];
    rev: string;
    credentials?: Record<string, unknown>;
  }): Promise<{ rev: string }> {
    try {
      const { type, ...body } = options;
      const response = await this.client.post('/flows', body, {
        headers: {
          'Node-RED-API-Version': 'v2',
          'Node-RED-Deployment-Type': type,
        },
      });
      const data = response.data;
      if (!data || typeof data !== 'object' || typeof data.rev !== 'string') {
        throw unexpectedBody(data, 'v2 deploy response');
      }
      return { rev: data.rev };
    } catch (error) {
      handleNodeRedError(error, 'deployFlowsWithRev');
    }
  }

  /**
   * Enable specific flow
   *
   * `PUT /flow/:id` already persists and deploys the tab (runtime
   * `updateFlow` → `setFlows(..., "flows")`), so no follow-up deploy is needed.
   */
  async enableFlow(flowId: string): Promise<void> {
    try {
      const flow = await this.getFlow(flowId);
      flow.disabled = false;
      // PUT /flow applies and persists the change immediately — no separate
      // deploy is needed. (The deployFlows call that used to run here always
      // failed with a 400: it sent a bare `null` body, which Node-RED's
      // body-parser rejects before the route handler runs.)
      await this.updateFlow(flowId, flow);
    } catch (error) {
      handleNodeRedError(error, `enableFlow(${flowId})`);
    }
  }

  /**
   * Disable specific flow
   *
   * `PUT /flow/:id` already persists and deploys the tab (runtime
   * `updateFlow` → `setFlows(..., "flows")`), so no follow-up deploy is needed.
   */
  async disableFlow(flowId: string): Promise<void> {
    try {
      const flow = await this.getFlow(flowId);
      flow.disabled = true;
      // Same as enableFlow: PUT /flow applies and persists the change
      // immediately; no separate deploy is needed (and the old one 400'd).
      await this.updateFlow(flowId, flow);
    } catch (error) {
      handleNodeRedError(error, `disableFlow(${flowId})`);
    }
  }

  // === Node Management ===

  /**
   * Get all available node types
   */
  async getNodeTypes(): Promise<NodeRedNodeType[]> {
    try {
      const response = await this.client.get('/nodes');
      return response.data;
    } catch (error) {
      handleNodeRedError(error, 'getNodeTypes');
    }
  }

  /**
   * Get specific node type
   */
  async getNodeType(nodeId: string): Promise<NodeRedNodeType> {
    try {
      // Node type IDs are '<module>/<name>' (e.g. 'node-red/inject') and legitimately
      // contain a '/', so this needs the library-path validator, not the single-segment one.
      this.assertSafeLibraryPath(nodeId, 'nodeId');
      const response = await this.client.get(`/nodes/${nodeId}`);
      return response.data;
    } catch (error) {
      handleNodeRedError(error, `getNodeType(${nodeId})`);
    }
  }

  /**
   * Enable node type
   */
  async enableNodeType(nodeId: string): Promise<void> {
    try {
      this.assertSafeLibraryPath(nodeId, 'nodeId');
      await this.client.put(`/nodes/${nodeId}`, { enabled: true });
    } catch (error) {
      handleNodeRedError(error, `enableNodeType(${nodeId})`);
    }
  }

  /**
   * Disable node type
   */
  async disableNodeType(nodeId: string): Promise<void> {
    try {
      this.assertSafeLibraryPath(nodeId, 'nodeId');
      await this.client.put(`/nodes/${nodeId}`, { enabled: false });
    } catch (error) {
      handleNodeRedError(error, `disableNodeType(${nodeId})`);
    }
  }

  /**
   * Install node module
   */
  async installNodeModule(moduleName: string, version?: string): Promise<void> {
    // Validate module name (npm package name format)
    if (!/^(@[a-z0-9][a-z0-9-._]*\/)?[a-z0-9][a-z0-9-._]*$/.test(moduleName)) {
      throw new Error(`Invalid module name: ${moduleName}`);
    }
    // Validate version if provided (semver-like)
    if (version && !/^[\d]+\.[\d]+\.[\d]+([-+][a-zA-Z0-9._-]+)?$/.test(version)) {
      throw new Error(`Invalid module version: ${version}`);
    }
    try {
      await this.client.post('/nodes', installRequestBody(moduleName, version));
    } catch (error) {
      handleNodeRedError(error, `installNodeModule(${moduleName})`);
    }
  }

  /**
   * Uninstall node module
   */
  async uninstallNodeModule(moduleName: string): Promise<void> {
    try {
      // npm package names may contain a scoped '@scope/name' segment; validate
      // against the same charset as installNodeModule rather than assertSafeSegment
      // (which disallows '@' and '/').
      if (!/^(@[a-z0-9][a-z0-9-._]*\/)?[a-z0-9][a-z0-9-._]*$/.test(moduleName)) {
        throw new Error(`Invalid module name: ${moduleName}`);
      }
      await this.client.delete(`/nodes/${moduleName}`);
    } catch (error) {
      handleNodeRedError(error, `uninstallNodeModule(${moduleName})`);
    }
  }

  // === Runtime Information ===

  /**
   * Get runtime settings
   */
  async getSettings(): Promise<NodeRedSettings> {
    try {
      const response = await this.client.get('/settings');
      return response.data;
    } catch (error) {
      handleNodeRedError(error, 'getSettings');
    }
  }

  /**
   * Get runtime information.
   *
   * Sourced from GET /diagnostics (GET /admin/info, used previously, is not
   * part of Node-RED's Admin API and always 404s). The report is mapped onto
   * NodeRedRuntimeInfo rather than passed through: /diagnostics reports
   * `runtime.modules` as module -> version *string* where the contract is
   * module -> { version }, and has no per-type node counts at all, so those
   * are counted from the deployed flows.
   */
  async getRuntimeInfo(): Promise<NodeRedRuntimeInfo> {
    try {
      // Raw client calls rather than getFlows()/getSettings(): those already
      // wrap failures in a NodeRedError, which carries no .response, so
      // wrapping it again below would collapse a real 401/403 into a flat 500.
      const [report, flowsResponse] = await Promise.all([
        this.fetchDiagnosticsReport(),
        this.client.get('/flows'),
      ]);
      const settings = report ? undefined : (await this.client.get('/settings')).data;
      return buildRuntimeInfo(report, flowsResponse.data, settings);
    } catch (error) {
      handleNodeRedError(error, 'getRuntimeInfo');
    }
  }

  /**
   * GET /diagnostics, or null when the endpoint is unavailable rather than
   * broken: Node-RED answers 403 `diagnostics.disabled` when diagnostics are
   * switched off in settings, and 404 on versions predating the endpoint.
   * Both mean "fall back to /settings". Anything else is a real failure and
   * propagates.
   */
  private async fetchDiagnosticsReport(): Promise<unknown> {
    let data: unknown;
    try {
      data = (await this.client.get('/diagnostics')).data;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (status === 403 || status === 404) {
        return null;
      }
      throw error;
    }
    // null means "unavailable", so an empty 200 body must not be read as it.
    if (data === null || data === undefined) throw unexpectedBody(data, 'diagnostics data');
    return data;
  }

  /**
   * Get flow status
   */
  async getFlowStatus(): Promise<NodeRedFlowStatus> {
    try {
      const response = await this.client.get('/flows/state');
      return response.data;
    } catch (error) {
      handleNodeRedError(error, 'getFlowStatus');
    }
  }

  /**
   * Start flows
   */
  async startFlows(): Promise<void> {
    try {
      await this.client.post('/flows/state', { state: 'start' });
    } catch (error) {
      handleNodeRedError(error, 'startFlows');
    }
  }

  /**
   * Stop flows
   */
  async stopFlows(): Promise<void> {
    try {
      await this.client.post('/flows/state', { state: 'stop' });
    } catch (error) {
      handleNodeRedError(error, 'stopFlows');
    }
  }

  // === Context and Global Variables ===

  /**
   * Get global context
   */
  async getGlobalContext(key?: string): Promise<any> {
    try {
      if (key) this.assertSafeSegment(key, 'key');
      const url = key ? `/context/global/${key}` : '/context/global';
      const response = await this.client.get(url);
      return response.data;
    } catch (error) {
      handleNodeRedError(error, `getGlobalContext(${key || 'all'})`);
    }
  }

  // The admin API has no way to WRITE context: Node-RED only registers
  // GET and DELETE routes for /context (verified in editor-api lib/admin),
  // so setGlobalContext/setFlowContext (PUT /context/...) were removed —
  // they could only ever fail. To set context, deploy a function node that
  // calls global.set()/flow.set().

  /**
   * Delete global context key
   */
  async deleteGlobalContext(key: string): Promise<void> {
    try {
      this.assertSafeSegment(key, 'key');
      await this.client.delete(`/context/global/${key}`);
    } catch (error) {
      handleNodeRedError(error, `deleteGlobalContext(${key})`);
    }
  }

  /**
   * Get flow context
   */
  async getFlowContext(flowId: string, key?: string): Promise<any> {
    try {
      this.assertSafeSegment(flowId, 'flowId');
      if (key) this.assertSafeSegment(key, 'key');
      const url = key ? `/context/flow/${flowId}/${key}` : `/context/flow/${flowId}`;
      const response = await this.client.get(url);
      return response.data;
    } catch (error) {
      handleNodeRedError(error, `getFlowContext(${flowId}, ${key || 'all'})`);
    }
  }

  // === Library Management ===

  /**
   * Get library entries
   */
  async getLibraryEntries(type = 'flows'): Promise<any[]> {
    try {
      this.assertSafeSegment(type, 'type');
      const response = await this.client.get(`/library/${type}`);
      return response.data;
    } catch (error) {
      handleNodeRedError(error, `getLibraryEntries(${type})`);
    }
  }

  /**
   * Save to library
   */
  async saveToLibrary(type: string, path: string, data: any): Promise<void> {
    try {
      this.assertSafeSegment(type, 'type');
      this.assertSafeLibraryPath(path, 'path');
      await this.client.post(`/library/${type}/${path}`, data);
    } catch (error) {
      handleNodeRedError(error, `saveToLibrary(${type}, ${path})`);
    }
  }

  /**
   * Load from library
   */
  async loadFromLibrary(type: string, path: string): Promise<any> {
    try {
      this.assertSafeSegment(type, 'type');
      this.assertSafeLibraryPath(path, 'path');
      const response = await this.client.get(`/library/${type}/${path}`);
      return response.data;
    } catch (error) {
      handleNodeRedError(error, `loadFromLibrary(${type}, ${path})`);
    }
  }

  // === Authentication and Authorization ===

  /**
   * Login to Node-RED (if auth is enabled)
   */
  async login(username: string, password: string): Promise<{ access_token: string }> {
    try {
      const response = await this.client.post('/auth/token', {
        client_id: 'node-red-admin',
        grant_type: 'password',
        scope: getNodeRedAuthScope(),
        username,
        password,
      });
      return response.data;
    } catch (error) {
      handleNodeRedError(error, 'login');
    }
  }

  /**
   * Refresh authentication token
   */
  async refreshToken(refreshToken: string): Promise<{ access_token: string }> {
    try {
      const response = await this.client.post('/auth/token', {
        client_id: 'node-red-admin',
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });
      return response.data;
    } catch (error) {
      handleNodeRedError(error, 'refreshToken');
    }
  }

  /**
   * Get current authentication status
   */
  async getAuthStatus(): Promise<any> {
    try {
      const response = await this.client.get('/auth/login');
      return response.data;
    } catch (error) {
      handleNodeRedError(error, 'getAuthStatus');
    }
  }

  /**
   * Search for Node-RED modules online
   */
  async searchModules(
    query: string,
    category: 'all' | 'contrib' | 'dashboard' = 'all',
    limit = 10
  ): Promise<ModuleSearchResult> {
    try {
      // Search npm registry for node-red modules
      const searchQuery =
        category === 'contrib'
          ? `node-red-contrib ${query}`
          : category === 'dashboard'
            ? `node-red-dashboard ${query}`
            : `node-red ${query}`;

      const response = await axios.get(`https://registry.npmjs.org/-/v1/search`, {
        params: {
          text: searchQuery,
          size: limit,
          quality: 0.65,
          popularity: 0.98,
          maintenance: 0.5,
        },
        timeout: 10000,
      });

      const modules: NodeRedModule[] = response.data.objects
        .filter(
          (pkg: any) =>
            pkg.package.name.startsWith('node-red') ||
            pkg.package.keywords?.some((k: string) => k.includes('node-red'))
        )
        .map((pkg: any) => ({
          name: pkg.package.name,
          version: pkg.package.version,
          description: pkg.package.description,
          author: pkg.package.author?.name || pkg.package.publisher?.name,
          keywords: pkg.package.keywords || [],
          repository: pkg.package.links?.repository,
          downloads: pkg.score?.detail?.popularity,
          updated: pkg.package.date,
        }));

      return {
        modules,
        total: modules.length,
        query: searchQuery,
      };
    } catch (error) {
      handleNodeRedError(error, `searchModules(${query})`);
    }
  }

  /**
   * Install a Node-RED module via palette management
   */
  async installModule(moduleName: string, version?: string): Promise<ModuleInstallResult> {
    try {
      const moduleToInstall = version ? `${moduleName}@${version}` : moduleName;

      await this.client.post('/nodes', installRequestBody(moduleName, version));

      return {
        success: true,
        module: moduleName,
        version: version ?? undefined,
        message: `Module ${moduleToInstall} installed successfully`,
      };
    } catch (error) {
      const errorMessage = describeInstallError(error);
      return {
        success: false,
        module: moduleName,
        version: version ?? undefined,
        message: `Failed to install ${moduleName}: ${errorMessage}`,
      };
    }
  }

  /**
   * Get installed Node-RED modules
   */
  async getInstalledModules(): Promise<NodeRedModule[]> {
    try {
      const response = await this.client.get('/nodes');
      const nodes = response.data;

      // Group nodes by module
      const moduleMap = new Map<string, NodeRedModule>();

      for (const node of nodes) {
        if (node.module && node.module !== 'node-red') {
          if (!moduleMap.has(node.module)) {
            moduleMap.set(node.module, {
              name: node.module,
              version: node.version || 'unknown',
              description: `Module containing ${node.name} node type`,
            });
          }
        }
      }

      return Array.from(moduleMap.values());
    } catch (error) {
      handleNodeRedError(error, 'getInstalledModules');
    }
  }

  // === Utility Methods ===

  /**
   * Get Node-RED version information
   */
  async getVersion(): Promise<string> {
    try {
      const info = await this.getRuntimeInfo();
      return info.version;
    } catch (error) {
      handleNodeRedError(error, 'getVersion');
    }
  }

  /**
   * Check if Node-RED is healthy
   */
  async healthCheck(): Promise<{ healthy: boolean; details: any }> {
    try {
      // getRuntimeInfo() would fetch /flows (and /settings on its fallback
      // path) again, so fetch each endpoint once and build the info locally.
      const [settings, flows, report] = await Promise.all([
        this.getSettings(),
        this.getFlows(),
        this.fetchDiagnosticsReport(),
      ]);
      const runtime = buildRuntimeInfo(report, flows, settings);

      return {
        healthy: true,
        details: {
          version: runtime.version,
          flowCount: flows.length,
          nodeCount: Object.keys(runtime.nodes).length,
          memory: runtime.memory,
        },
      };
    } catch (error) {
      return {
        healthy: false,
        details: {
          error: error instanceof Error ? error.message : 'Unknown error',
        },
      };
    }
  }
}
