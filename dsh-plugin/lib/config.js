/**
 * Config received by the plugin row: the schema (settings-page field table) and parsing at read
 * time; the public export surface is re-exported in src/index.ts.
 */
import z from '@deepseek-ai/schemastery';
/**
 * The loader's Config schema: the settings-page field table. Two hard rules (following the
 * conclusions in dsh-zen-remote src/config.ts):
 * 1. `z.any()` on every field is intentional — a schemastery type mismatch makes the loader drop
 *    the whole row and the plugin never loads; validity checking belongs to the read site
 *    (resolveWatchSettings); the schema only tells the settings page which fields exist.
 * 2. `.volatile()` on every field is not an optimization but a requirement — DSH's settings service
 *    renders forms only for volatile fields; non-volatile fields are invisible on the settings page
 *    and cannot be saved. The cost is that apply receives a `{ get() }` live reference instead of a
 *    value: reading must unwrap on the spot (unwrapVolatile).
 *
 * No `.default()`: schema defaults would be written into every row at load time; the fallback
 * semantics of the config (such as execPath falling back to PATH) are covered by resolveWatchSettings.
 */
export const Config = z.object({
    execPath: z.any().volatile(),
    watchMode: z.any().volatile(),
    announceToAgent: z.any().volatile(),
});
/**
 * Strips the `{ get() }` reference the loader wraps around volatile fields (duck-typing, following
 * dsh-zen-remote src/config.ts's unwrapVolatile); non-wrapped values pass through unchanged.
 */
export function unwrapVolatile(value) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        return value.get();
    }
    return value;
}
/** Row config → settings. Garbage in/fallback out: a non-string or empty execPath falls back to the default; watchMode only accepts the literal 'on-demand'. */
export function resolveWatchSettings(config) {
    const execPath = unwrapVolatile(config.execPath);
    const watchMode = unwrapVolatile(config.watchMode);
    const announceToAgent = unwrapVolatile(config.announceToAgent);
    return {
        execPath: typeof execPath === 'string' && execPath.trim() ? execPath.trim() : 'zcode-executor',
        watchMode: watchMode === 'on-demand' ? 'on-demand' : 'always',
        announceToAgent: announceToAgent !== false,
    };
}
//# sourceMappingURL=config.js.map
