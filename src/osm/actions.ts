import type { Entity, Member, Node, Relation, Way } from './model';

/** Takes an action to do, or to collect into a composite action (Potlatch 3's performAction). */
export type Perform = (action: UndoableAction) => void;

/** Base class of the actions that can be done and undone (Potlatch 3 UndoableAction). */
export class UndoableAction {
  static readonly FAIL = 0;
  static readonly SUCCESS = 1;
  static readonly NO_CHANGE = 2;
  name = '';

  /** Do the action. */
  doAction(): number {
    return UndoableAction.FAIL;
  }

  /** Undo the action. */
  undoAction(): number {
    return UndoableAction.FAIL;
  }

  /** Take over the previous action, as successive moves of one node do. */
  mergePrevious(_previous: UndoableAction): boolean {
    return false;
  }
}

/**
 * An action on one entity, which marks it modified, and on undo marks it unmodified again unless it was modified
 * before (Potlatch 3 UndoableEntityAction).
 */
export class UndoableEntityAction extends UndoableAction {
  wasDirty = false;
  entity: Entity;
  private initialised = false;

  /** Create an action on `entity`. */
  constructor(entity: Entity, name: string) {
    super();
    this.entity = entity;
    this.name = name;
  }

  /** Mark the entity modified. */
  protected markDirty(): void {
    if (!this.initialised) this.init();
    if (!this.wasDirty) this.entity.modified = true;
  }

  /** Mark the entity unmodified, unless it was modified before this action. */
  protected markClean(): void {
    if (!this.initialised) this.init();
    if (!this.wasDirty) this.entity.modified = false;
  }

  /** Record whether the entity was modified before this action. */
  private init(): void {
    this.wasDirty = this.entity.modified;
    this.initialised = true;
  }
}

/** Actions done and undone together as one (Potlatch 3 CompositeUndoableAction). */
export class CompositeUndoableAction extends UndoableAction {
  private actions: UndoableAction[] = [];
  private actionsDone = false;

  /** Create an empty composite action. */
  constructor(name: string) {
    super();
    this.name = name;
  }

  /** Add an action, to be done with the others. */
  push: Perform = action => {
    this.actions.push(action);
  };

  /** Do all actions. If one fails, the ones before it are undone. */
  override doAction(): number {
    if (this.actionsDone) return UndoableAction.FAIL;
    let somethingDone = false;
    for (let i = 0; i < this.actions.length; i++) {
      const result = this.actions[i].doAction();
      if (result === UndoableAction.NO_CHANGE) {
        this.actions.splice(i, 1);
        i--;
      } else if (result === UndoableAction.FAIL) {
        this.undoFrom(i);
        return UndoableAction.FAIL;
      } else {
        somethingDone = true;
      }
    }
    this.actionsDone = true;
    return somethingDone ? UndoableAction.SUCCESS : UndoableAction.NO_CHANGE;
  }

  /** Undo all actions, last first. */
  override undoAction(): number {
    if (!this.actionsDone) return UndoableAction.FAIL;
    this.undoFrom(this.actions.length);
    return UndoableAction.SUCCESS;
  }

  /** Undo the actions before `index`, last first. */
  private undoFrom(index: number): void {
    for (let i = index - 1; i >= 0; i--) this.actions[i].undoAction();
    this.actionsDone = false;
  }
}

/** The actions that can be undone and redone (Potlatch 3 MainUndoStack). */
export class UndoStack {
  onChange: () => void = () => {};
  private undoActions: UndoableAction[] = [];
  private redoActions: UndoableAction[] = [];

  /** Do an action and put it on the undo stack, merged into the previous one where it can be. */
  addAction: Perform = action => {
    const result = action.doAction();
    if (result === UndoableAction.FAIL) throw new Error(`Failure performing ${action.name}`);
    if (result === UndoableAction.NO_CHANGE) return;
    const previous = this.undoActions[this.undoActions.length - 1];
    if (previous && action.mergePrevious(previous)) {
      (action as UndoableEntityAction).wasDirty = (previous as UndoableEntityAction).wasDirty;
      this.undoActions.pop();
    }
    this.undoActions.push(action);
    this.redoActions = [];
    this.onChange();
  };

  /** Whether there is an action to undo. */
  canUndo(): boolean {
    return this.undoActions.length > 0;
  }

  /** Whether there is an action to redo. */
  canRedo(): boolean {
    return this.redoActions.length > 0;
  }

  /** Undo the last action and put it on the redo stack. */
  undo(): void {
    const action = this.undoActions.pop();
    if (!action) return;
    action.undoAction();
    this.redoActions.push(action);
    this.onChange();
  }

  /** Redo the last undone action. */
  redo(): void {
    const action = this.redoActions.pop();
    if (!action) return;
    action.doAction();
    this.undoActions.push(action);
    this.onChange();
  }
}

/** Add a new entity to the graph; undoing it deletes the entity (Potlatch 3 CreateEntityAction). */
export class CreateEntityAction extends UndoableEntityAction {
  private setCreate: (entity: Entity) => void;
  private deleteAction: UndoableAction | null = null;

  /** Create the action; `setCreate` adds the entity to the graph. */
  constructor(entity: Entity, setCreate: (entity: Entity) => void) {
    super(entity, 'Create');
    this.setCreate = setCreate;
  }

  /** Add the entity, or undelete it when redone. */
  override doAction(): number {
    if (this.deleteAction) this.deleteAction.undoAction();
    else this.setCreate(this.entity);
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Delete the entity. */
  override undoAction(): number {
    if (!this.deleteAction) this.entity.remove(action => { this.deleteAction = action; });
    this.deleteAction!.doAction();
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}

/** Move a node. Moves of one node within a second of each other are undone as one (Potlatch 3 MoveNodeAction). */
export class MoveNodeAction extends UndoableEntityAction {
  private createTime = Date.now();
  private oldLat = 0;
  private oldLon = 0;
  private newLat: number;
  private newLon: number;

  /** Create a move of `node` to newLat/newLon. */
  constructor(node: Node, newLat: number, newLon: number) {
    super(node, `Move to ${newLon},${newLat}`);
    this.newLat = newLat;
    this.newLon = newLon;
  }

  /** Move the node. */
  override doAction(): number {
    const node = this.entity as Node;
    this.oldLat = node.lat;
    this.oldLon = node.lon;
    if (this.oldLat === this.newLat && this.oldLon === this.newLon) return UndoableAction.NO_CHANGE;
    node.lat = this.newLat;
    node.lon = this.newLon;
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Move the node back. */
  override undoAction(): number {
    const node = this.entity as Node;
    node.lat = this.oldLat;
    node.lon = this.oldLon;
    this.markClean();
    return UndoableAction.SUCCESS;
  }

  /** Merge with a move of the same node less than a second earlier. */
  override mergePrevious(prev: UndoableAction): boolean {
    if (!(prev instanceof MoveNodeAction)) return false;
    if (prev.entity === this.entity && prev.createTime + 1000 > this.createTime) {
      this.oldLat = prev.oldLat;
      this.oldLon = prev.oldLon;
      return true;
    }
    return false;
  }
}

/** Set or delete a tag. Changes to the same tag in a row are undone as one (Potlatch 3 SetTagAction). */
export class SetTagAction extends UndoableEntityAction {
  private oldValue: string | undefined;
  private key: string;
  private value: string | null;

  /** Create the action; a null value deletes the tag. */
  constructor(entity: Entity, key: string, value: string | null) {
    super(entity, `Set ${key}=${value}`);
    this.key = key;
    this.value = value === null ? null : value.substring(0, 255);
  }

  /** Set the tag, deleting it if the value is null or empty. */
  override doAction(): number {
    const tags = this.entity.tags;
    this.oldValue = tags[this.key];
    if (!(this.oldValue === undefined && this.value === null) && (this.value === null || this.key === '' || this.oldValue !== this.value)) {
      if (this.value === null || this.key === '' || this.value === '') delete tags[this.key];
      else tags[this.key] = this.value;
      this.markDirty();
      return UndoableAction.SUCCESS;
    }
    return UndoableAction.NO_CHANGE;
  }

  /** Restore the old value. */
  override undoAction(): number {
    const tags = this.entity.tags;
    if (this.oldValue === undefined || this.oldValue === '') delete tags[this.key];
    else tags[this.key] = this.oldValue;
    this.markClean();
    return UndoableAction.SUCCESS;
  }

  /** Merge with a change to the same tag of the same entity. */
  override mergePrevious(prev: UndoableAction): boolean {
    if (!(prev instanceof SetTagAction)) return false;
    if (prev.entity === this.entity && prev.key === this.key) {
      this.oldValue = prev.oldValue;
      return true;
    }
    return false;
  }
}

/** Insert a node into a way; an index of -1 appends it (Potlatch 3 AddNodeToWayAction). */
export class AddNodeToWayAction extends UndoableEntityAction {
  private node: Node;
  private nodeList: Node[];
  private index: number;

  /** Create the action. */
  constructor(way: Way, node: Node, nodeList: Node[], index: number) {
    super(way, `Add node ${node.id} to`);
    this.node = node;
    this.nodeList = nodeList;
    this.index = index;
  }

  /** Insert the node. */
  override doAction(): number {
    if (this.index === -1) this.index = this.nodeList.length;
    this.node.parents.add(this.entity as Way);
    this.nodeList.splice(this.index, 0, this.node);
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Take the node out again. */
  override undoAction(): number {
    const [removed] = this.nodeList.splice(this.index, 1);
    if (!this.nodeList.includes(removed)) removed.parents.delete(this.entity as Way);
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}

/**
 * Remove every occurrence of a node from a way, with any repeated node left next to it. The way is marked deleted
 * when no nodes are left (Potlatch 3 RemoveNodeFromWayAction).
 */
export class RemoveNodeFromWayAction extends UndoableEntityAction {
  private node: Node;
  private nodeList: Node[];
  private nodeRemovedFrom: [Node, number][] = [];

  /** Create the action. */
  constructor(way: Way, node: Node, nodeList: Node[]) {
    super(way, `Remove node ${node.id} from`);
    this.node = node;
    this.nodeList = nodeList;
  }

  /** Remove the node. */
  override doAction(): number {
    this.nodeRemovedFrom = [];
    let i: number;
    while ((i = this.nodeList.indexOf(this.node)) > -1) {
      this.nodeList.splice(i, 1);
      this.nodeRemovedFrom.push([this.node, i]);
      while (i > 0 && this.nodeList[i - 1] === this.nodeList[i]) {
        const node2 = this.nodeList.splice(i, 1)[0];
        this.nodeRemovedFrom.push([node2, i]);
      }
    }
    if (this.nodeRemovedFrom.length > 0) {
      this.node.parents.delete(this.entity as Way);
      this.entity.deleted = this.nodeList.length === 0;
      this.markDirty();
      return UndoableAction.SUCCESS;
    }
    return UndoableAction.NO_CHANGE;
  }

  /** Put the removed nodes back where they were. */
  override undoAction(): number {
    this.node.parents.add(this.entity as Way);
    for (let i = this.nodeRemovedFrom.length - 1; i >= 0; i--) {
      const [reinstate, index] = this.nodeRemovedFrom[i];
      this.nodeList.splice(index, 0, reinstate);
    }
    this.entity.deleted = this.nodeList.length === 0;
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}

/**
 * Remove the node at an index from a way, with the nodes after it that repeat it or the node before it
 * (Potlatch 3 RemoveNodeByIndexAction).
 */
export class RemoveNodeByIndexAction extends UndoableEntityAction {
  private nodeList: Node[];
  private index: number;
  private removed: Node[] = [];

  /** Create the action. */
  constructor(way: Way, nodeList: Node[], index: number) {
    super(way, `Remove node ${nodeList[index].id} from position ${index}`);
    this.nodeList = nodeList;
    this.index = index;
  }

  /** Remove the node. */
  override doAction(): number {
    const way = this.entity as Way;
    const preceding = this.index > 1 ? this.nodeList[this.index - 1] : null;
    const node = this.nodeList[this.index];
    this.removed = [];
    while (this.nodeList[this.index] === node || (this.nodeList[this.index] === preceding && preceding !== null)) {
      const removedNode = this.nodeList.splice(this.index, 1)[0];
      this.removed.push(removedNode);
      if (!this.nodeList.includes(removedNode)) removedNode.parents.delete(way);
    }
    way.deleted = this.nodeList.length === 0;
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Put the removed nodes back. */
  override undoAction(): number {
    const way = this.entity as Way;
    for (let i = this.removed.length - 1; i >= 0; i--) {
      this.nodeList.splice(this.index, 0, this.removed[i]);
      this.removed[i].parents.add(way);
    }
    way.deleted = this.nodeList.length === 0;
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}

/** Delete a node, removing it from its ways and relations first (Potlatch 3 DeleteNodeAction). */
export class DeleteNodeAction extends UndoableEntityAction {
  private setDeleted: (deleted: boolean) => void;
  private effects: CompositeUndoableAction | null = null;

  /** Create the action. */
  constructor(node: Node, setDeleted: (deleted: boolean) => void) {
    super(node, 'Delete');
    this.setDeleted = setDeleted;
  }

  /** Delete the node. A new node that is deleted leaves nothing to upload, so it is unmodified. */
  override doAction(): number {
    const node = this.entity as Node;
    if (node.deleted) return UndoableAction.NO_CHANGE;
    this.effects = new CompositeUndoableAction('Delete refs');
    node.removeFromParents(this.effects.push);
    this.effects.doAction();
    this.setDeleted(true);
    if (node.id < 0) this.markClean();
    else this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Undelete the node and put it back into its ways and relations. */
  override undoAction(): number {
    const node = this.entity as Node;
    this.setDeleted(false);
    if (node.id < 0) this.markDirty();
    else this.markClean();
    if (this.effects) this.effects.undoAction();
    return UndoableAction.SUCCESS;
  }
}

/**
 * Delete a way, removing it from its relations. Its nodes that are left in nothing else and have no interesting
 * tags are deleted too (Potlatch 3 DeleteWayAction).
 */
export class DeleteWayAction extends UndoableEntityAction {
  private setDeleted: (deleted: boolean) => void;
  private effects: CompositeUndoableAction | null = null;
  private nodeList: Node[];
  private oldNodeList: Node[] = [];

  /** Create the action. */
  constructor(way: Way, setDeleted: (deleted: boolean) => void, nodeList: Node[]) {
    super(way, 'Delete');
    this.setDeleted = setDeleted;
    this.nodeList = nodeList;
  }

  /** Delete the way. */
  override doAction(): number {
    const way = this.entity as Way;
    if (way.deleted) return UndoableAction.NO_CHANGE;
    this.effects = new CompositeUndoableAction('Delete refs');
    way.removeFromParents(this.effects.push);
    this.oldNodeList = this.nodeList.slice();
    while (this.nodeList.length > 0) {
      const node = this.nodeList.pop()!;
      node.parents.delete(way);
      if (node.parents.size === 0 && !node.hasInterestingTags()) node.remove(this.effects.push);
    }
    this.effects.doAction();
    this.setDeleted(true);
    if (way.id < 0) this.markClean();
    else this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Undelete the way with its nodes. */
  override undoAction(): number {
    const way = this.entity as Way;
    this.setDeleted(false);
    if (way.id < 0) this.markDirty();
    else this.markClean();
    if (this.effects) this.effects.undoAction();
    for (const node of this.oldNodeList) {
      this.nodeList.push(node);
      node.parents.add(way);
    }
    return UndoableAction.SUCCESS;
  }
}

/**
 * Delete a relation, removing it from its parent relations. Its member list stays, so that undo needs only to link
 * the members back (Potlatch 3 DeleteRelationAction).
 */
export class DeleteRelationAction extends UndoableEntityAction {
  private setDeleted: (deleted: boolean) => void;
  private effects: CompositeUndoableAction | null = null;

  /** Create the action. */
  constructor(relation: Relation, setDeleted: (deleted: boolean) => void) {
    super(relation, 'Delete');
    this.setDeleted = setDeleted;
  }

  /** Delete the relation. */
  override doAction(): number {
    const relation = this.entity as Relation;
    if (relation.deleted) return UndoableAction.NO_CHANGE;
    this.effects = new CompositeUndoableAction('Delete refs');
    relation.removeFromParents(this.effects.push);
    for (const m of relation.members) relation.graph.entity(m.type, m.ref)?.parents.delete(relation);
    this.effects.doAction();
    this.setDeleted(true);
    if (relation.id < 0) this.markClean();
    else this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Undelete the relation and link its members back. */
  override undoAction(): number {
    const relation = this.entity as Relation;
    this.setDeleted(false);
    if (relation.id < 0) this.markDirty();
    else this.markClean();
    if (this.effects) this.effects.undoAction();
    for (const m of relation.members) relation.graph.entity(m.type, m.ref)?.parents.add(relation);
    return UndoableAction.SUCCESS;
  }
}

/** Insert a member into a relation; an index of -1 appends it (Potlatch 3 AddMemberToRelationAction). */
export class AddMemberToRelationAction extends UndoableEntityAction {
  private index: number;
  private member: Member;
  private memberList: Member[];

  /** Create the action. */
  constructor(rel: Relation, index: number, member: Member, memberList: Member[]) {
    super(rel, `Add ${member.type} ${member.ref} at position ${index} to`);
    this.index = index;
    this.member = member;
    this.memberList = memberList;
  }

  /** Insert the member. */
  override doAction(): number {
    const rel = this.entity as Relation;
    if (this.index === -1) this.index = this.memberList.length;
    this.memberList.splice(this.index, 0, this.member);
    rel.graph.entity(this.member.type, this.member.ref)?.parents.add(rel);
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Take the member out again. */
  override undoAction(): number {
    const rel = this.entity as Relation;
    this.memberList.splice(this.index, 1);
    const e = rel.graph.entity(this.member.type, this.member.ref);
    if (e && rel.findEntityMemberIndex(e) === -1) e.parents.delete(rel);
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}

/** Remove every membership of an entity from a relation (Potlatch 3 RemoveEntityFromRelationAction). */
export class RemoveEntityFromRelationAction extends UndoableEntityAction {
  private member: Entity;
  private memberList: Member[];
  private memberRemovedFrom: number[] = [];
  private removedMembers: Member[] = [];

  /** Create the action. */
  constructor(rel: Relation, member: Entity, memberList: Member[]) {
    super(rel, `Remove ${member.type} ${member.id} from`);
    this.member = member;
    this.memberList = memberList;
  }

  /** Remove the memberships. */
  override doAction(): number {
    const rel = this.entity as Relation;
    this.memberRemovedFrom = [];
    this.removedMembers = [];
    let i: number;
    while ((i = rel.findEntityMemberIndex(this.member)) > -1) {
      this.removedMembers.push(this.memberList.splice(i, 1)[0]);
      this.memberRemovedFrom.push(i);
    }
    if (this.removedMembers.length > 0) {
      this.member.parents.delete(rel);
      this.markDirty();
      return UndoableAction.SUCCESS;
    }
    return UndoableAction.NO_CHANGE;
  }

  /** Put the memberships back where they were. */
  override undoAction(): number {
    this.member.parents.add(this.entity as Relation);
    for (let i = this.removedMembers.length - 1; i >= 0; i--) this.memberList.splice(this.memberRemovedFrom[i], 0, this.removedMembers[i]);
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}

/** Remove the member at an index from a relation (Potlatch 3 RemoveMemberByIndexAction). */
export class RemoveMemberByIndexAction extends UndoableEntityAction {
  private members: Member[];
  private index: number;
  private removed: Member | null = null;

  /** Create the action. */
  constructor(relation: Relation, members: Member[], index: number) {
    super(relation, `Remove member at index ${index}`);
    this.members = members;
    this.index = index;
  }

  /** Remove the member. */
  override doAction(): number {
    const relation = this.entity as Relation;
    this.removed = this.members.splice(this.index, 1)[0];
    const e = relation.graph.entity(this.removed.type, this.removed.ref);
    if (e && relation.findEntityMemberIndex(e) === -1) e.parents.delete(relation);
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Put the member back. */
  override undoAction(): number {
    const relation = this.entity as Relation;
    this.members.splice(this.index, 0, this.removed!);
    relation.graph.entity(this.removed!.type, this.removed!.ref)?.parents.add(relation);
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}
