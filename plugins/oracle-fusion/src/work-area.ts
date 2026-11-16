import { ToolError } from '@opentabs-dev/plugin-sdk';
import { type RichResponse, richEvent } from './adf-protocol.js';
import type { AdfWindow, RichEvent } from './adf-window.js';

/** Hidden button on the home page that receives tile clicks. */
const HOME_NAVIGATION_TRIGGER = 'pt1:hidden';

/** A tile on the Fusion home page that opens a work area. */
export interface HomeTile {
  id: string;
  label: string;
  group: string;
}

const isHomeTile = (value: unknown): value is HomeTile => {
  if (typeof value !== 'object' || value === null) return false;
  const tile = value as Record<string, unknown>;
  return typeof tile.id === 'string' && typeof tile.label === 'string' && typeof tile.group === 'string';
};

/**
 * Reads the tiles of the home page. The page hands them to its layout script as a JSON
 * array of flat objects, so each object literal is parsed on its own.
 */
export const parseHomeTiles = (homeHtml: string): HomeTile[] => {
  const tiles: HomeTile[] = [];
  for (const [literal] of homeHtml.matchAll(/\{"id":"[^{}]*\}/g)) {
    try {
      const value: unknown = JSON.parse(literal);
      if (isHomeTile(value)) tiles.push({ id: value.id, label: value.label, group: value.group });
    } catch {
      // Not a tile: the pattern also matches script text that is not JSON.
    }
  }
  return tiles;
};

const textOf = (element: Element): string => element.textContent?.trim() ?? '';

/** Title of the icon of the panel drawer tab that lists a work area's tasks. */
const TASKS_TAB_TITLE = 'Tasks';

/**
 * Finds the drawer tab of a work area's panel that lists its tasks, or returns null when the
 * work area has none. Work areas give the tab ids of their own (`…_itemNode_InvTasksList`,
 * `…_FOTsdiItemRegionalArea`), so the tab is found by its icon, which every work area titles
 * Tasks.
 */
export const findTasksTab = (workArea: RichResponse): string | null => {
  const icon = [...workArea.document.querySelectorAll('[id*=":_FOTsdi"][id$="::icon"]')].find(
    candidate => candidate.getAttribute('title') === TASKS_TAB_TITLE,
  );
  return icon ? icon.id.slice(0, -'::icon'.length) : null;
};

const selectedValues = (document: Document): Record<string, string> =>
  Object.fromEntries(
    [...document.querySelectorAll<HTMLSelectElement>('select[name]')].map(select => [select.name, select.value]),
  );

/**
 * Event that switches the Tasks panel to the named category of tasks (Inventory, Counts,
 * and so on), or null when the panel already lists that category. The panel has a single
 * category list.
 */
export const categoryChangeEvent = (tasksPanel: RichResponse, category: string): RichEvent | null => {
  const list = tasksPanel.document.querySelector<HTMLSelectElement>('select[name]');
  if (!list) return null;
  const option = [...list.options].find(candidate => candidate.text.trim() === category);
  if (!option) {
    throw ToolError.validation(
      `The Oracle Fusion Tasks panel has no "${category}" category. Categories: ` +
        `${[...list.options].map(candidate => candidate.text.trim()).join(', ')}.`,
    );
  }
  if (option.selected) return null;
  return {
    source: list.name,
    payload: richEvent('valueChange', { autoSubmit: true, suppressMessageShow: 'true' }),
    fields: { [list.name]: option.value },
  };
};

/**
 * Finds the work area tile a home page shows under a label, ignoring case. A missing tile is
 * an error naming the tiles shown and the plugin setting that renames the work area.
 */
export const findHomeTile = (homeHtml: string, label: string, setting: string): HomeTile => {
  const tiles = parseHomeTiles(homeHtml);
  const tile = tiles.find(candidate => candidate.label.trim().toLowerCase() === label.trim().toLowerCase());
  if (!tile) {
    throw ToolError.validation(
      `The Oracle Fusion home page has no tile labelled "${label}". Tiles shown to this user: ` +
        `${tiles.map(candidate => candidate.label).join(', ') || 'none'}. If your organization renamed the ` +
        `work area, set the plugin's "${setting}" setting to the tile's label.`,
    );
  }
  return tile;
};

/** A task link of a work area's Tasks panel, with the panel's fields its click submits. */
export interface TaskLink {
  id: string;
  /** Region the task opens in, processed and re-rendered with the click. */
  region: string;
  fields: Record<string, string>;
}

/**
 * Finds a task's link in a work area's task panel.
 *
 * This replays the clicks a user makes: the home page tile, the Tasks tab of the work
 * area's panel drawer, and the task category when the work area groups its tasks. The task
 * links only exist once the Tasks tab has been opened, and the task panel's category list is
 * submitted with the click the same way the page submits it.
 *
 * The chosen category belongs to the user's Fusion session rather than to a window, so it
 * is whichever category was last picked in any window, and is set here every time.
 */
export const findTaskLink = async (
  adfWindow: AdfWindow,
  tile: HomeTile,
  category: string | undefined,
  task: string,
): Promise<TaskLink> => {
  const workArea = await adfWindow.submit({
    source: HOME_NAVIGATION_TRIGGER,
    payload: richEvent('iconClicked', { _custom: true, itemNodeId: tile.id, groupNodeId: tile.group }),
  });

  const tasksTab = findTasksTab(workArea);
  if (!tasksTab) {
    throw ToolError.validation(`The Oracle Fusion work area "${tile.label}" has no Tasks panel.`);
  }

  const panel = await adfWindow.submit({ source: tasksTab, payload: richEvent('disclosure', { expand: true }) });
  const categoryChange = category ? categoryChangeEvent(panel, category) : null;
  const tasks = categoryChange ? await adfWindow.submit(categoryChange) : panel;
  const links = [...tasks.document.querySelectorAll('a[id]')].filter(link => textOf(link) !== '');
  const link = links.find(candidate => textOf(candidate) === task);
  if (!link) {
    throw ToolError.validation(
      `The Oracle Fusion work area "${tile.label}" has no ${category ? `${category} ` : ''}task named "${task}". ` +
        `Tasks shown to this user: ${links.map(textOf).join(', ') || 'none'}.`,
    );
  }

  return { id: link.id, region: link.id.split(':').slice(0, -2).join(':'), fields: selectedValues(tasks.document) };
};

/**
 * Opens a task from its link and returns the task's page. The link stays usable once the
 * task's tab is closed, which opens the task afresh in the same window.
 */
export const openTaskLink = (adfWindow: AdfWindow, link: TaskLink): Promise<RichResponse> =>
  adfWindow.submit({
    source: link.id,
    payload: richEvent('action'),
    fields: link.fields,
    render: link.region,
    process: link.region,
  });

/** Opens a task from a work area's task panel, as `findTaskLink` finds it, and returns the task's page. */
export const openTask = async (
  adfWindow: AdfWindow,
  tile: HomeTile,
  category: string | undefined,
  task: string,
): Promise<RichResponse> => openTaskLink(adfWindow, await findTaskLink(adfWindow, tile, category, task));
