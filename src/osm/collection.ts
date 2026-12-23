import { CompositeUndoableAction, SetTagAction, type Perform } from './actions';
import type { Entity, Relation, Tags } from './model';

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

  /**
   * Each relation of the objects once, with their role, `DIFFERENT` where they differ, and whether all the objects are
   * in it (Potlatch 3 EntityCollection.getRelationMemberships).
   */
  get relationMemberships(): { relation: Relation; role: string; universal: boolean }[] {
    const relations = new Map<Relation, { role: string; count: number }>();
    for (const e of this.entities) {
      for (const rel of e.parentRelations) {
        for (const i of rel.findEntityMemberIndexes(e)) {
          const role = rel.members[i].role;
          const r = relations.get(rel);
          if (!r) relations.set(rel, { role, count: 0 });
          else if (r.role !== role) r.role = DIFFERENT;
        }
        const r = relations.get(rel);
        if (r) r.count++;
      }
    }
    return [...relations].map(([relation, r]) => ({ relation, role: r.role, universal: r.count === this.entities.length }));
  }

  /** Give every membership of the objects in `relation` the role, as one action; the role `DIFFERENT` changes nothing. */
  setRole(relation: Relation, role: string, performAction: Perform): void {
    if (role === DIFFERENT) return;
    const undo = new CompositeUndoableAction('Set role on selection');
    for (const e of this.entities) {
      for (const i of relation.findEntityMemberIndexes(e)) {
        if (relation.members[i].role !== role) relation.setMember(i, { type: e.type, ref: e.id, role }, undo.push);
      }
    }
    performAction(undo);
  }

  /** Add the objects that are not in `relation` to it, with no role, as one action. */
  addToRelation(relation: Relation, performAction: Perform): void {
    const undo = new CompositeUndoableAction('Add selection to relation');
    for (const e of this.entities) if (relation.findEntityMemberIndex(e) === -1) relation.appendMember({ type: e.type, ref: e.id, role: '' }, undo.push);
    performAction(undo);
  }

  /** Remove the objects from `relation` as one action, deleting it when nothing else is left in it. */
  removeFromRelation(relation: Relation, performAction: Perform): void {
    const undo = new CompositeUndoableAction('Remove selection from relations');
    if (relation.members.every(m => this.entities.some(e => e.type === m.type && e.id === m.ref))) relation.remove(undo.push);
    else for (const e of this.entities) if (relation.findEntityMemberIndex(e) !== -1) relation.removeMember(e, undo.push);
    performAction(undo);
  }
}
