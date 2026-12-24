/**
 * The coding agent. The store needs only what is exported here.
 *
 *   const agent = createAgent(deps, saved);   // `saved` is what `deps.save` was last given, or nothing for a new conversation
 *
 * `deps.save` receives `agent.data`: a `SessionData` that also carries the agent's own `extra` field (checkpoints
 * for undo and what the model has read). It is plain data: store the object as it is and hand it back as `saved`.
 */
export { createAgent } from './agent';
export { COMMANDS, type CommandInfo } from './commands';
export { NOTE_FILES } from './context';
export { sessionTitle, type StoredSession } from './session';
export { TOOL_LIST } from './tools';
