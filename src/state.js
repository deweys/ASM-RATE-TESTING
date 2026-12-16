import { env, baseSettings, profiles, applyPatch } from './config.js';
import { load, save } from './store.js';

export const state = { profile: 'off', settings: baseSettings() };

function fromProfile(name, app) {
  const s = baseSettings();
  if (app) s.app = { ...app };
  applyPatch(s, profiles[name]);
  return s;
}

const saved = load('settings.json', null);
if (saved && saved.settings) {
  const s = baseSettings();
  applyPatch(s, saved.settings); // ignores anything invalid
  state.settings = s;
  state.profile = typeof saved.profile === 'string' ? saved.profile : 'custom';
} else {
  if (!profiles[env.profile]) console.warn(`[state] unknown PROFILE "${env.profile}", using "off"`);
  state.profile = profiles[env.profile] ? env.profile : 'off';
  state.settings = fromProfile(state.profile);
}

const persist = () => save('settings.json', { profile: state.profile, settings: state.settings });

export function setProfile(name) {
  if (!Object.hasOwn(profiles, name)) return false;
  state.settings = fromProfile(name, state.settings.app);
  state.profile = name;
  persist();
  return true;
}

export function patchSettings(patch) {
  const draft = structuredClone(state.settings);
  const errors = applyPatch(draft, patch);
  if (errors.length) return errors;
  state.settings = draft;
  if (Object.keys(patch).some((k) => k !== 'app')) state.profile = 'custom';
  persist();
  return [];
}
