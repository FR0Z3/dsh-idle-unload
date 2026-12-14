/** Host half: nothing to mount. The plugin's whole job happens in the renderer. */
export const name = 'idle-unload';

/** Required entry point; there is no Host state to own. */
export function apply() {}
