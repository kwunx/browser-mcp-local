import './view-core.js';
import {diagnostics, formatReport, copyReport} from './diagnostics.js';

export function render(state, actions, options = {}) {
  return globalThis.WorkspaceRenderer.render(state, actions, {
    ...options,
    services: {snapshot: () => diagnostics.snapshot(), formatReport, copyReport, ...options.services}
  });
}
