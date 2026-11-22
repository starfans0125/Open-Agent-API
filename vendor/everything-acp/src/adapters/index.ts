import type { Manifest } from '../manifest.js';
import type { AdapterSession, SessionContext } from '../types.js';
import { commandSession } from './command.js';
import { claudeSession } from './claude.js';
import { httpSession } from './http.js';
import { ptySession } from './pty.js';
import { browserSession } from './browser.js';
import { desktopSession } from './desktop.js';
import { pathToFileURL } from 'node:url';
import { recipeSession } from './recipe.js';
import { jsonlSession } from './jsonl.js';

export async function createSession(config: Exclude<Manifest, { type: 'acp' }>, session: SessionContext): Promise<AdapterSession> {
  switch (config.type) {
    case 'jsonl': return jsonlSession(config, session);
    case 'recipe': return recipeSession(config, session);
    case 'command': return commandSession(config, session);
    case 'claude': return claudeSession(config, session);
    case 'http': return httpSession(config);
    case 'pty': return ptySession(config, session);
    case 'browser': return browserSession(config);
    case 'desktop': return desktopSession(config, session);
    case 'module': {
      const module = await import(pathToFileURL(config.module).href);
      if (typeof module.createAdapterSession !== 'function') throw new Error('Module must export createAdapterSession(config, session).');
      const adapter = await module.createAdapterSession(config, session);
      if (typeof adapter?.run !== 'function' || typeof adapter?.close !== 'function') throw new Error('Invalid adapter module.');
      return adapter;
    }
  }
}
