/**
 * UAS — gstack capability adapter (EC-009).
 *
 * gstack (`github.com/garrytan/gstack`, MIT) is a folder with one `SKILL.md`
 * at the top and one in each top-level folder (`review/SKILL.md`,
 * `ship/SKILL.md`). Deeper `SKILL.md` files are copies, not sources. The
 * format is the same as Superpowers, so this adapter reuses
 * `SuperpowersAdapter` and only filters the paths to import.
 */
import { SuperpowersAdapter, type SuperpowersAdapterOptions } from './superpowers.js';

/** True for the top-level `SKILL.md` and one folder deep (`<folder>/SKILL.md`), false for deeper copies. */
function gstackInclude(path: string): boolean {
  return path === 'SKILL.md' || (path.endsWith('/SKILL.md') && !path.slice(0, -'/SKILL.md'.length).includes('/'));
}

/** Build a gstack adapter (a Superpowers adapter restricted to top-level skills). */
export function createGstackAdapter(options: SuperpowersAdapterOptions = {}): SuperpowersAdapter {
  return new SuperpowersAdapter({
    sourceId: 'gstack',
    name: 'gstack',
    sourceRepo: 'github.com/garrytan/gstack',
    include: gstackInclude,
    ...options,
  });
}
