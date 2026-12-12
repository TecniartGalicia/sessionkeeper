import * as path from 'path';
import * as vscode from 'vscode';
import { l10n, ThemeColor, ThemeIcon, TreeItem, TreeItemCollapsibleState } from 'vscode';
import { isMemory, sessionKey, type DiscoveredSession } from '../core/discover';
import { projectSlug } from '../core/paths';
import { formatBytes, needsBackup, type BackupState } from '../core/status';
import type { DiscoverRequest, Keeper, SessionView } from '../service/keeper';

export type Node = ProjectNode | SessionNode;

export interface ProjectNode {
  readonly kind: 'project';
  readonly id: string;
  readonly label: string;
  readonly folder?: string;
  readonly open: boolean;
  readonly children: SessionView[];
}

export interface SessionNode {
  readonly kind: 'session';
  readonly view: SessionView;
}

const STATE_ICON: Record<BackupState, { icon: string; color: string; label: () => string }> = {
  new: { icon: 'circle-outline', color: 'charts.yellow', label: () => l10n.t('not backed up') },
  pending: { icon: 'cloud-upload', color: 'charts.blue', label: () => l10n.t('changed since last backup') },
  'backed-up': { icon: 'shield', color: 'charts.green', label: () => l10n.t('backed up') },
  orphan: { icon: 'archive', color: 'charts.orange', label: () => l10n.t('only in the vault') },
};

/** Cuántos proyectos salen desplegados: con todos abiertos, los recientes se pierden de vista. */
const OPEN_PROJECTS = 3;

export class SessionsProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  private readonly loadedAll = new vscode.EventEmitter<readonly SessionView[]>();
  /** Tras cada repaso completo. Los parciales no lo lanzan: no dicen nada de las demás. */
  readonly onDidLoadAll = this.loadedAll.event;

  private views: SessionView[] = [];
  private wanted: DiscoverRequest | undefined;
  private current: Promise<void> | undefined;
  private loaded = false;

  constructor(
    private readonly keeper: () => Keeper,
    private readonly log: (message: string) => void,
  ) {}

  /**
   * Vuelve a mirar el disco: entero o, si se dice qué ha cambiado, solo eso. Las peticiones que
   * llegan durante una pasada se juntan en la siguiente; la promesa acaba cuando la suya se ha
   * atendido.
   */
  refresh(request: DiscoverRequest = {}): Promise<void> {
    this.wanted = this.wanted ? join(this.wanted, request) : request;
    this.current ??= this.drain();
    return this.current;
  }

  private async drain(): Promise<void> {
    try {
      while (this.wanted) {
        const request = this.wanted;
        this.wanted = undefined;
        await this.load(this.loaded ? request : {});
      }
    } finally {
      this.current = undefined;
    }
  }

  private async load(request: DiscoverRequest): Promise<void> {
    const { views, warnings } = await this.keeper().discover(request);
    if (request.only) {
      const found = new Map(views.map((v) => [sessionKey(v.session), v]));
      const missing = [...request.only].some((key) => !found.has(`claude-code/${key}`));
      if (missing) {
        // Lo que ha cambiado es que ya no está: solo el repaso completo sabe si queda copia.
        await this.load({});
        return;
      }
      const rest = this.views.filter((v) => !found.has(sessionKey(v.session)));
      this.views = [...views, ...rest].sort((a, b) => b.session.lastModified - a.session.lastModified);
      this.changed.fire(undefined);
      return;
    }
    this.views = views;
    this.loaded = true;
    for (const warning of warnings) {
      this.log(`WARN ${warning}`);
    }
    this.changed.fire(undefined);
    this.loadedAll.fire(views);
  }

  get all(): readonly SessionView[] {
    return this.views;
  }

  sessionsNeedingBackup(): DiscoveredSession[] {
    // Las copias de Codex se siguen listando y restaurando sin licencia; hacer nuevas es de Pro.
    const codex = this.keeper().includesCodex;
    return this.views
      .filter((v) => needsBackup(v.status) && (codex || v.session.provider !== 'codex'))
      .map((v) => v.session);
  }

  getTreeItem(node: Node): TreeItem {
    return node.kind === 'project' ? projectItem(node) : sessionItem(node.view);
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (node) {
      return node.kind === 'project' ? node.children.map((view) => ({ kind: 'session', view })) : [];
    }
    if (!this.loaded) {
      await this.refresh();
    }
    return projectsOf(this.views);
  }

  dispose(): void {
    this.changed.dispose();
    this.loadedAll.dispose();
  }
}

function join(a: DiscoverRequest, b: DiscoverRequest): DiscoverRequest {
  if (!a.only || !b.only) {
    return {};
  }
  return { only: new Set([...a.only, ...b.only]), codex: a.codex || b.codex };
}

/** El principio del id; en Codex empieza por la fecha y solo distingue el final. */
function shortId(session: DiscoveredSession): string {
  return session.provider === 'codex' ? session.sessionId.slice(-8) : session.sessionId.slice(0, 8);
}

/** Nombre para enseñar: el título de la sesión o, si no lo hay, su id corto. */
export function displayTitle(session: DiscoveredSession): string {
  return isMemory(session) ? l10n.t('Project memory') : (session.title ?? shortId(session));
}

/** Carpeta del proyecto: la que dice la transcripción, si de verdad es la de este proyecto. */
function folderOf(views: readonly SessionView[]): string | undefined {
  const known = views.map((v) => v.session).filter((s) => s.cwd);
  // Sin distinguir mayúsculas: en Windows la misma carpeta llega unas veces como `C:` y otras `c:`.
  const exact = known.find(
    (s) => s.provider === 'codex' || projectSlug(s.cwd!).slug.toLowerCase() === s.projectSlug.toLowerCase(),
  );
  return exact?.cwd;
}

export function projectsOf(views: readonly SessionView[]): ProjectNode[] {
  const groups = new Map<string, SessionView[]>();
  for (const view of views) {
    const { provider, projectSlug: slug, cwd } = view.session;
    // Codex guarda por fecha, no por proyecto: se agrupa por la carpeta en la que se trabajó.
    const key = `${provider}/${provider === 'codex' && cwd ? cwd : slug}`;
    groups.set(key, [...(groups.get(key) ?? []), view]);
  }

  const projects = [...groups.entries()].map(([id, children]) => {
    const folder = folderOf(children);
    const { provider, projectSlug: slug } = children[0].session;
    children.sort(
      (a, b) =>
        Number(isMemory(b.session)) - Number(isMemory(a.session)) || b.session.lastModified - a.session.lastModified,
    );
    return {
      id,
      folder,
      name: folder ? baseOf(folder) : slug.replace(/^[A-Za-z]--/, ''),
      provider,
      latest: Math.max(...children.map((c) => c.session.lastModified)),
      children,
    };
  });
  projects.sort((a, b) => b.latest - a.latest);

  const repeated = new Map<string, number>();
  for (const p of projects) {
    const key = `${p.provider}/${p.name}`;
    repeated.set(key, (repeated.get(key) ?? 0) + 1);
  }
  return projects.map((p, i) => {
    const twin = (repeated.get(`${p.provider}/${p.name}`) ?? 0) > 1 && p.folder;
    const name = twin ? `${baseOf(path.win32.dirname(p.folder!))}/${p.name}` : p.name;
    return {
      kind: 'project',
      id: p.id,
      label: p.provider === 'codex' ? `Codex · ${name}` : name,
      folder: p.folder,
      open: i < OPEN_PROJECTS,
      children: p.children,
    };
  });
}

/** `path.win32` entiende las dos barras, así que sirve para rutas de cualquier sistema. */
function baseOf(folder: string): string {
  return path.win32.basename(folder) || folder;
}

function projectItem(node: ProjectNode): TreeItem {
  const item = new TreeItem(
    node.label,
    node.open ? TreeItemCollapsibleState.Expanded : TreeItemCollapsibleState.Collapsed,
  );
  const sessions = node.children.filter((c) => !isMemory(c.session)).length;
  const pending = node.children.filter((c) => needsBackup(c.status)).length;
  item.id = node.id;
  item.description = pending
    ? l10n.t('sessions: {0} · to back up: {1}', sessions, pending)
    : l10n.t('sessions: {0}', sessions);
  item.iconPath = new ThemeIcon('folder');
  item.contextValue = 'sk.project';
  item.tooltip = node.folder ?? node.label;
  return item;
}

function sessionItem(view: SessionView): TreeItem {
  const { session, status } = view;
  const memory = isMemory(session);
  const state = STATE_ICON[status.state];
  const title = displayTitle(session);
  const item = new TreeItem(title, TreeItemCollapsibleState.None);
  item.id = sessionKey(session);
  item.description = `${formatDate(session.lastModified)} · ${formatBytes(session.totalBytes)}`;
  item.iconPath = new ThemeIcon(state.icon, new ThemeColor(state.color));
  item.contextValue = `sk.${memory ? 'memory' : 'session'}.${status.state}`;
  item.accessibilityInformation = { label: `${title}, ${state.label()}, ${item.description}` };

  const gone = status.state === 'orphan' ? 0 : session.parts.filter((p) => p.gone).length;
  const facts = [
    `${l10n.t('State')}: ${state.label()}`,
    `${l10n.t('Size')}: ${formatBytes(session.totalBytes)} (${l10n.t('files: {0}', session.parts.length)})`,
    status.pendingBytes
      ? `${l10n.t('Pending')}: ${formatBytes(status.pendingBytes)}`
      : `${l10n.t('Last backup')}: ${status.lastBackupAt ? formatDate(Date.parse(status.lastBackupAt), true) : '—'}`,
    ...(status.generations > 1 && !memory ? [`${l10n.t('Versions')}: ${status.generations}`] : []),
    ...(gone ? [l10n.t('Files no longer on disk, only in the vault: {0}', gone)] : []),
    ...(session.cwd ? [session.cwd] : []),
    ...(memory ? [] : [session.sessionId]),
  ];
  // Texto plano, no Markdown: el título sale de la transcripción y puede traer cualquier cosa.
  item.tooltip = [title, '', ...facts].join('\n');
  return item;
}

export function formatDate(ms: number, withTime = false): string {
  return withTime
    ? new Date(ms).toLocaleString(vscode.env.language, { dateStyle: 'medium', timeStyle: 'short' })
    : new Date(ms).toLocaleDateString(vscode.env.language);
}
