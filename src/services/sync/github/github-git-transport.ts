import { hasAsciiControlCharacter } from '@platform/validation/ascii-control';
import { GithubApiError, githubApiClient } from '@services/sync/github/github-api-client';
import {
  encodeGithubBranchPath,
  encodeGithubRepositoryPath,
  normalizeGithubBranch,
  normalizeGithubRepository,
} from '@services/sync/github/settings-store';

const GIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const GITHUB_SYNC_COMMIT_MESSAGE = 'SyncNos GitHub sync';

export type GithubStagedOperation =
  | { type: 'write'; path: string; content: string | Uint8Array; requireAbsentOrSame?: true }
  | { type: 'reuse'; path: string; sha: string; requireAbsentOrSame?: true }
  | { type: 'delete'; path: string };

type GithubDeleteResolution =
  | { path: string; status: 'present' }
  | { path: string; status: 'absent' }
  | { path: string; status: 'failure' };

type GithubTreeResolution = {
  operations: GithubStagedOperation[];
  deletes: GithubDeleteResolution[];
};

type GithubGitTransportErrorCode =
  | 'github_git_path_conflict'
  | 'github_git_tree_read_failed'
  | 'github_git_path_invalid'
  | 'github_git_branch_invalid'
  | 'github_git_sha_invalid'
  | 'github_git_delete_resolution_failed'
  | 'github_git_response_invalid'
  | 'github_git_branch_race'
  | 'github_git_branch_race_exhausted';

class GithubGitTransportError extends Error {
  constructor(readonly code: GithubGitTransportErrorCode) {
    super(code);
    this.name = 'GithubGitTransportError';
  }
}

type GithubApiReader = {
  get<T>(path: string): Promise<T>;
};

type GithubGitApi = GithubApiReader & {
  post<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
};

type GitTreeEntry = {
  type: 'blob' | 'tree' | 'other';
  sha: string;
};

type ParsedTree = Map<string, GitTreeEntry>;

function requireGitSha(value: unknown): string {
  if (typeof value !== 'string' || value !== value.trim() || !GIT_SHA_RE.test(value)) {
    throw new GithubGitTransportError('github_git_sha_invalid');
  }
  return value.toLowerCase();
}

function requireResponseGitSha(value: unknown): string {
  if (typeof value !== 'string' || !GIT_SHA_RE.test(value)) {
    throw new GithubGitTransportError('github_git_response_invalid');
  }
  return value.toLowerCase();
}

export function validateGithubGitPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value !== value.trim()) {
    throw new GithubGitTransportError('github_git_path_invalid');
  }
  if (value.startsWith('/') || value.includes('\\') || hasAsciiControlCharacter(value)) {
    throw new GithubGitTransportError('github_git_path_invalid');
  }
  const segments = value.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new GithubGitTransportError('github_git_path_invalid');
  }
  const lower = value.toLowerCase();
  if (lower === '.github/workflows' || lower.startsWith('.github/workflows/')) {
    throw new GithubGitTransportError('github_git_path_invalid');
  }
  return value;
}

export function validateGithubStagedOperations(operations: readonly GithubStagedOperation[]): GithubStagedOperation[] {
  const paths = new Set(operations.map((operation) => validateGithubGitPath(operation.path)));
  return operations.map((operation) => {
    const path = operation.path;
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i++) {
      if (paths.has(segments.slice(0, i).join('/'))) throw new GithubGitTransportError('github_git_path_conflict');
    }
    return operation.type === 'reuse'
      ? { ...operation, path, sha: requireGitSha(operation.sha) }
      : { ...operation, path };
  });
}

function parseTree(value: unknown): ParsedTree | null {
  const raw = value as any;
  if (!raw || typeof raw !== 'object' || raw.truncated !== false || !Array.isArray(raw.tree)) return null;
  const entries = new Map<string, GitTreeEntry>();
  for (const item of raw.tree) {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string') return null;
    if (item.path.includes('/') || !item.path || item.path === '.' || item.path === '..') return null;
    if (typeof item.sha !== 'string' || !GIT_SHA_RE.test(item.sha)) return null;
    if (entries.has(item.path)) return null;
    const type = item.type === 'blob' || item.type === 'tree' ? item.type : 'other';
    entries.set(item.path, { type, sha: item.sha.toLowerCase() });
  }
  return entries;
}

export async function resolveGithubTreeOperations(
  input: { repository: string; treeSha: string; operations: readonly GithubStagedOperation[] },
  api: GithubApiReader = githubApiClient,
): Promise<GithubTreeResolution> {
  const repository = normalizeGithubRepository(input.repository);
  if (!repository) throw new GithubGitTransportError('github_git_path_invalid');
  const encodedRepository = encodeGithubRepositoryPath(repository);
  const rootTreeSha = requireGitSha(input.treeSha);
  const operations = input.operations;
  const treeCache = new Map<string, ParsedTree | null>();

  async function getTree(sha: string): Promise<ParsedTree | null> {
    if (treeCache.has(sha)) return treeCache.get(sha) ?? null;
    try {
      const raw = await api.get<any>(`/repos/${encodedRepository}/git/trees/${encodeURIComponent(sha)}`);
      const parsed = parseTree(raw);
      treeCache.set(sha, parsed);
      return parsed;
    } catch (_error) {
      treeCache.set(sha, null);
      return null;
    }
  }

  async function resolvePath(operation: GithubStagedOperation): Promise<GithubDeleteResolution> {
    const path = operation.path;
    const deleting = operation.type === 'delete';
    const segments = path.split('/');
    let currentTreeSha = rootTreeSha;
    for (let index = 0; index < segments.length; index += 1) {
      const tree = await getTree(currentTreeSha);
      if (!tree) {
        if (!deleting) throw new GithubGitTransportError('github_git_tree_read_failed');
        return { path, status: 'failure' };
      }
      const entry = tree.get(segments[index]);
      if (!entry) return { path, status: 'absent' };
      const final = index === segments.length - 1;
      if (final) {
        if (entry.type !== 'blob') {
          if (!deleting) throw new GithubGitTransportError('github_git_path_conflict');
          return { path, status: 'failure' };
        }
        if (operation.type !== 'delete' && operation.requireAbsentOrSame) {
          // A new output path has no recorded overwrite authority. Identical bytes permit safe retries.
          if (operation.type === 'reuse') {
            if (entry.sha !== operation.sha) throw new GithubGitTransportError('github_git_path_conflict');
          } else {
            const existing = await api.get<any>(`/repos/${encodedRepository}/git/blobs/${entry.sha}`);
            const bytes =
              typeof operation.content === 'string' ? new TextEncoder().encode(operation.content) : operation.content;
            if (
              existing?.encoding !== 'base64' ||
              typeof existing.content !== 'string' ||
              existing.content.replace(/\s/g, '') !== bytesToBase64(bytes)
            ) {
              throw new GithubGitTransportError('github_git_path_conflict');
            }
          }
        }
        return { path, status: 'present' };
      }
      if (entry.type !== 'tree') {
        if (!deleting) throw new GithubGitTransportError('github_git_path_conflict');
        return { path, status: entry.type === 'blob' ? 'absent' : 'failure' };
      }
      currentTreeSha = entry.sha;
    }
    return { path, status: 'failure' };
  }

  const deletes: GithubDeleteResolution[] = [];
  const kept: GithubStagedOperation[] = [];
  for (const operation of operations) {
    if (operation.type !== 'delete') {
      await resolvePath(operation);
      kept.push(operation);
      continue;
    }
    const resolution = await resolvePath(operation);
    deletes.push(resolution);
    if (resolution.status === 'failure') return { operations: [], deletes };
    if (resolution.status === 'present') kept.push(operation);
  }
  return { operations: kept, deletes };
}

export type GithubFinalFileResolution =
  | { path: string; status: 'written' | 'reused'; sha: string }
  | { path: string; status: 'deleted' | 'absent' };

export type GithubGitTransactionResult = {
  status: 'no_changes' | 'committed';
  files: GithubFinalFileResolution[];
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export async function createGithubBlob(
  input: { repository: string; content: string | Uint8Array },
  api: Pick<GithubGitApi, 'post'> = githubApiClient,
): Promise<{ sha: string }> {
  const repository = normalizeGithubRepository(input.repository);
  if (!repository) throw new GithubGitTransportError('github_git_path_invalid');
  const encodedRepository = encodeGithubRepositoryPath(repository);
  let body: { content: string; encoding: 'base64' | 'utf-8' };
  if (input.content instanceof Uint8Array) {
    body = { content: bytesToBase64(input.content), encoding: 'base64' };
  } else if (typeof input.content === 'string') {
    body = { content: input.content, encoding: 'utf-8' };
  } else {
    throw new GithubGitTransportError('github_git_path_invalid');
  }
  const response = await api.post<any>(`/repos/${encodedRepository}/git/blobs`, body);
  return { sha: requireResponseGitSha(response?.sha) };
}

function isRefBranchRace(error: unknown): boolean {
  return (
    error instanceof GithubApiError &&
    error.status === 422 &&
    /(?:not (?:a )?fast[- ]forward|non-fast[- ]forward)/i.test(error.safeMessage)
  );
}

export async function commitGithubStagedOperationsOnce(
  input: {
    repository: string;
    branch: string;
    headSha: string;
    treeSha: string;
    operations: readonly GithubStagedOperation[];
  },
  api: GithubGitApi = githubApiClient,
): Promise<GithubGitTransactionResult> {
  const repository = normalizeGithubRepository(input.repository);
  if (!repository) throw new GithubGitTransportError('github_git_path_invalid');
  const branch = normalizeGithubBranch(input.branch);
  if (!branch) throw new GithubGitTransportError('github_git_branch_invalid');
  const encodedRepository = encodeGithubRepositoryPath(repository);
  const encodedBranch = encodeGithubBranchPath(branch);
  const headSha = requireGitSha(input.headSha);
  const baseTreeSha = requireGitSha(input.treeSha);
  const operations = input.operations;

  const deleteResolution = await resolveGithubTreeOperations({ repository, treeSha: baseTreeSha, operations }, api);
  if (deleteResolution.deletes.some((item) => item.status === 'failure')) {
    throw new GithubGitTransportError('github_git_delete_resolution_failed');
  }
  const deleteByPath = new Map(deleteResolution.deletes.map((item) => [item.path, item] as const));
  const blobByPath = new Map<string, { status: 'written' | 'reused'; sha: string }>();
  const treeEntries: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string | null }> = [];

  for (const operation of deleteResolution.operations) {
    if (operation.type === 'write') {
      const blob = await createGithubBlob({ repository, content: operation.content }, api);
      blobByPath.set(operation.path, { status: 'written', sha: blob.sha });
      treeEntries.push({ path: operation.path, mode: '100644', type: 'blob', sha: blob.sha });
      continue;
    }
    if (operation.type === 'reuse') {
      blobByPath.set(operation.path, { status: 'reused', sha: operation.sha });
      treeEntries.push({ path: operation.path, mode: '100644', type: 'blob', sha: operation.sha });
      continue;
    }
    treeEntries.push({ path: operation.path, mode: '100644', type: 'blob', sha: null });
  }

  const files = (): GithubFinalFileResolution[] =>
    operations.map((operation) => {
      if (operation.type === 'write' || operation.type === 'reuse') {
        const resolved = blobByPath.get(operation.path);
        if (!resolved) throw new GithubGitTransportError('github_git_response_invalid');
        return { path: operation.path, ...resolved };
      }
      const resolved = deleteByPath.get(operation.path);
      if (!resolved || resolved.status === 'failure') throw new GithubGitTransportError('github_git_response_invalid');
      return { path: operation.path, status: resolved.status === 'absent' ? 'absent' : 'deleted' };
    });

  if (treeEntries.length === 0) return { status: 'no_changes', files: files() };

  const treeResponse = await api.post<any>(`/repos/${encodedRepository}/git/trees`, {
    base_tree: baseTreeSha,
    tree: treeEntries,
  });
  const treeSha = requireResponseGitSha(treeResponse?.sha);
  if (treeSha === baseTreeSha) {
    if (deleteResolution.deletes.some((item) => item.status === 'present')) {
      throw new GithubGitTransportError('github_git_response_invalid');
    }
    return { status: 'no_changes', files: files() };
  }

  const commitResponse = await api.post<any>(`/repos/${encodedRepository}/git/commits`, {
    message: GITHUB_SYNC_COMMIT_MESSAGE,
    tree: treeSha,
    parents: [headSha],
  });
  const commitSha = requireResponseGitSha(commitResponse?.sha);
  let refResponse: any;
  try {
    refResponse = await api.patch<any>(`/repos/${encodedRepository}/git/refs/heads/${encodedBranch}`, {
      sha: commitSha,
      force: false,
    });
  } catch (error) {
    if (isRefBranchRace(error)) throw new GithubGitTransportError('github_git_branch_race');
    throw error;
  }
  const updatedSha = requireResponseGitSha(refResponse?.object?.sha);
  if (updatedSha !== commitSha) throw new GithubGitTransportError('github_git_response_invalid');

  return { status: 'committed', files: files() };
}

const GITHUB_BRANCH_RACE_MAX_ATTEMPTS = 3;

async function resolveGithubBranchState(
  repository: string,
  branch: string,
  api: Pick<GithubGitApi, 'get'>,
): Promise<{ headSha: string; treeSha: string }> {
  const encodedRepository = encodeGithubRepositoryPath(repository);
  const encodedBranch = encodeGithubBranchPath(branch);
  const ref = await api.get<any>(`/repos/${encodedRepository}/git/ref/heads/${encodedBranch}`);
  if (ref?.object?.type !== 'commit') throw new GithubGitTransportError('github_git_response_invalid');
  const headSha = requireResponseGitSha(ref?.object?.sha);
  const commit = await api.get<any>(`/repos/${encodedRepository}/git/commits/${encodeURIComponent(headSha)}`);
  const treeSha = requireResponseGitSha(commit?.tree?.sha);
  return { headSha, treeSha };
}

export async function commitGithubStagedOperations(
  input: { repository: string; branch: string; operations: readonly GithubStagedOperation[] },
  api: GithubGitApi = githubApiClient,
): Promise<GithubGitTransactionResult> {
  const repository = normalizeGithubRepository(input.repository);
  if (!repository) throw new GithubGitTransportError('github_git_path_invalid');
  const branch = normalizeGithubBranch(input.branch);
  if (!branch) throw new GithubGitTransportError('github_git_branch_invalid');
  const operations = validateGithubStagedOperations(input.operations);

  for (let attempt = 1; attempt <= GITHUB_BRANCH_RACE_MAX_ATTEMPTS; attempt += 1) {
    const state = await resolveGithubBranchState(repository, branch, api);
    try {
      return await commitGithubStagedOperationsOnce({ repository, branch, ...state, operations }, api);
    } catch (error) {
      if (!(error instanceof GithubGitTransportError) || error.code !== 'github_git_branch_race') throw error;
      if (attempt >= GITHUB_BRANCH_RACE_MAX_ATTEMPTS) {
        throw new GithubGitTransportError('github_git_branch_race_exhausted');
      }
    }
  }
  throw new GithubGitTransportError('github_git_branch_race_exhausted');
}
