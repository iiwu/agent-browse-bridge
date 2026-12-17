import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import yaml from 'js-yaml';
import type { SiteId } from './adapters/types.js';
import type { TrackerOptions } from './tracker.js';
import { defaultTracker } from './tracker.js';
import type { FeishuConfig } from './channels/feishu.js';
import type { DingtalkConfig } from './channels/dingtalk.js';
import type { RunnerConfig } from './channels/runner.js';
import type { NotifyConfig } from './notify.js';

export interface Config {
  relay?: string;
  relayToken?: string;
  /** `browse` executable used to auto-start the relay (default: ~/.local/bin/browse.exe or PATH). */
  browseCli?: string;
  group?: string;
  /** Tab id per site key (`hark`, `muse`, `muse@firefox`…). Default: the part before `@`. */
  tabs?: Record<string, string>;
  /**
   * Extra browsers besides the relay's default (the Edge extension): `firefox: {}` connects the user's Firefox through
   * WebDriver BiDi at start (needs `browse firefox`, relaunches Firefox once; its tabs come back). Sites bound to it are
   * configured as `tabs: { "muse@firefox": muse-ff }` (any tab id; must be a lowercase slug).
   */
  browsers?: Record<string, { connect?: boolean; profile?: string; app?: string }>;
  defaultTask?: { site: SiteId; name: string };
  tracker?: Partial<TrackerOptions>;
  channels?: {
    console?: { enabled?: boolean };
    feishu?: FeishuConfig & { enabled?: boolean };
    dingtalk?: DingtalkConfig & { enabled?: boolean };
    runner?: RunnerConfig & { enabled?: boolean };
  };
  /** Proactive notices (new replies while nobody waits, questions, blocked composer) while the site is idle. */
  notify?: NotifyConfig;
  /** Keep the Browse relay alive with a status call every N minutes (relay idles out after 30 min). */
  web?: { enabled?: boolean; host?: string; port?: number; token?: string };
  heartbeatMinutes?: number;
}

export function loadConfig(path?: string): Config {
  const candidates = [
    path,
    process.env.AGENT_BRIDGE_CONFIG,
    resolve('config.yaml'),
    resolve('config.json'),
    join(homedir(), '.config', 'agent-bridge', 'config.yaml'),
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (existsSync(p)) {
      const raw = readFileSync(p, 'utf8');
      const parsed = /\.ya?ml$/i.test(p) ? yaml.load(raw) : JSON.parse(raw);
      return { ...(parsed as Config), __file: p } as Config;
    }
  }
  return {};
}

export const defaults = {
  tracker: defaultTracker,
  heartbeatMinutes: 10,
  group: 'agent-bridge',
};
