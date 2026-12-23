import { CompositeUndoableAction, SetTagAction, type Perform } from './actions';
import type { Entity, Tags } from './model';

/** The value shown for a tag or role that differs between the selected objects (Potlatch 3 EntityCollection.DIFFERENT). */
export const DIFFERENT = '<different>';

/** Several selected nodes and ways, whose tags are edited together (Potlatch 3 EntityCollection). */
export class EntityCollection {
  entities: Entity[];

  /** Collect `entities`. */
  constructor(entities: Entity[]) {
    this.entities = entities;
  }

  /** The tags of all the objects; a tag that differs or is missing on some has the value `DIFFERENT`. */
  get tags(): Tags {
    const merged: Tags = { ...this.entities[0].tags };
    for (const e of this.entities) {
      for (const k of Object.keys(e.tags)) if (merged[k] !== e.tags[k]) merged[k] = DIFFERENT;
      for (const k of Object.keys(merged)) if (e.tags[k] !== merged[k]) merged[k] = DIFFERENT;
    }
    return merged;
  }

  /** Set a tag on all the objects as one action; the value `DIFFERENT` changes nothing. */
  setTag(key: string, value: string | null, performAction: Perform): void {
    if (value === DIFFERENT) return;
    const undo = new CompositeUndoableAction('Set tag on selection');
    for (const e of this.entities) undo.push(new SetTagAction(e, key, value));
    performAction(undo);
  }

  /** Rename a tag on the objects that have it, as one action. */
  renameTag(oldKey: string, newKey: string, performAction: Perform): void {
    const undo = new CompositeUndoableAction('Rename tag on selection');
    for (const e of this.entities) if (e.tags[oldKey] !== undefined) e.renameTag(oldKey, newKey, undo.push);
    performAction(undo);
  }
}
