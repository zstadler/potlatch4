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

  /** Unmodified entities that stay loaded, so that they can be undone. */
  keeps(): Entity[] {
    return [];
  }

  /** Whether the action changes an entity that passes `test`. */
  affects(_test: (entity: Entity) => boolean): boolean {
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

  /** Whether the entity passes `test`. */
  override affects(test: (entity: Entity) => boolean): boolean {
    return test(this.entity);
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

/**
 * Actions done and undone together as one (Potlatch 3 CompositeUndoableAction). Subclasses add their actions in
 * `build`, which runs on the first `doAction` only, so that a redo repeats the same actions.
 */
export class CompositeUndoableAction extends UndoableAction {
  private actions: UndoableAction[] = [];
  private actionsDone = false;
  private built = false;

  /** Create an empty composite action. */
  constructor(name: string) {
    super();
    this.name = name;
  }

  /** Add an action, to be done with the others. */
  push: Perform = action => {
    this.actions.push(action);
  };

  /** Add the actions; called once, on the first `doAction`. */
  protected build(): void {}

  /** Whether one of the actions changes an entity that passes `test`. */
  override affects(test: (entity: Entity) => boolean): boolean {
    return this.actions.some(a => a.affects(test));
  }

  /** Do all actions. If one fails, the ones before it are undone. */
  override doAction(): number {
    if (this.actionsDone) return UndoableAction.FAIL;
    if (!this.built) {
      this.built = true;
      this.build();
    }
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

  /** Undo all actions, last first. If one cannot be undone, the ones after it are done again. */
  override undoAction(): number {
    if (!this.actionsDone) return UndoableAction.FAIL;
    return this.undoFrom(this.actions.length);
  }

  /** Undo the actions before `index`, last first. */
  private undoFrom(index: number): number {
    for (let i = index - 1; i >= 0; i--) {
      if (this.actions[i].undoAction() === UndoableAction.FAIL) {
        for (let j = i + 1; j < index; j++) this.actions[j].doAction();
        return UndoableAction.FAIL;
      }
    }
    this.actionsDone = false;
    return UndoableAction.SUCCESS;
  }
}

/** The actions that can be undone and redone (Potlatch 3 MainUndoStack). */
export class UndoStack {
  /** Called after an action was done, undone or redone, or with null when all were forgotten. */
  onChange: (action: UndoableAction | null) => void = () => {};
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
    this.onChange(action);
  };

  /** Forget all actions, after a save or a change made outside the stack (Potlatch 3 MainUndoStack.breakUndo). */
  breakUndo(): void {
    this.undoActions = [];
    this.redoActions = [];
    this.onChange(null);
  }

  /** The action that the next undo undoes. */
  get lastAction(): UndoableAction | null {
    return this.undoActions[this.undoActions.length - 1] ?? null;
  }

  /** The action that the next redo repeats. */
  get nextRedo(): UndoableAction | null {
    return this.redoActions[this.redoActions.length - 1] ?? null;
  }

  /** Entities that the actions need to stay loaded. */
  keeps(): Entity[] {
    return [...this.undoActions, ...this.redoActions].flatMap(a => a.keeps());
  }

  /** Whether there is an action to undo. */
  canUndo(): boolean {
    return this.undoActions.length > 0;
  }

  /** Whether there is an action to redo. */
  canRedo(): boolean {
    return this.redoActions.length > 0;
  }

  /**
   * Undo the last action and put it on the redo stack; an action that cannot be undone stays. When the undo leaves a
   * new way with one node, which `AddNodeToWayAction` then marks deleted, the way's creation is undone with it.
   */
  undo(): void {
    const action = this.undoActions.pop();
    if (!action) return;
    if (action.undoAction() === UndoableAction.FAIL) {
      this.undoActions.push(action);
      return;
    }
    this.redoActions.push(action);
    const previous = this.undoActions[this.undoActions.length - 1];
    if (previous && createsDeletedWay(previous)) {
      this.undoActions.pop();
      previous.undoAction();
      this.redoActions.push(previous);
    }
    this.onChange(action);
  }

  /** Redo the last undone action, and the action after it when this one creates a way that is still deleted. */
  redo(): void {
    const action = this.redoActions.pop();
    if (!action) return;
    redoAction(action);
    this.undoActions.push(action);
    const next = this.redoActions[this.redoActions.length - 1];
    if (next && createsDeletedWay(action)) {
      this.redoActions.pop();
      redoAction(next);
      this.undoActions.push(next);
    }
    this.onChange(action);
  }

  /**
   * Undo the last action if it is of `type`, and passes `test` if given, and drop it, so that redo cannot bring back
   * what was cancelled (Potlatch 3 MainUndoStack.undoIfAction keeps it for redo).
   */
  undoIfAction<T extends UndoableAction>(type: abstract new (...args: never[]) => T, test: (action: T) => boolean = () => true): boolean {
    const last = this.undoActions[this.undoActions.length - 1];
    if (!(last instanceof type) || !test(last)) return false;
    const redoDepth = this.redoActions.length;
    this.undo();
    this.redoActions.length = redoDepth;
    return true;
  }
}

/**
 * Do `action` again. One merged into a change of nothing, such as a tag set and deleted again, changes nothing on redo
 * either, but still marks its entity modified as before its undo.
 */
function redoAction(action: UndoableAction): void {
  if (action.doAction() === UndoableAction.NO_CHANGE && action instanceof UndoableEntityAction && !action.wasDirty) action.entity.modified = true;
}

/** Whether `action` creates a way that is now deleted, as `AddNodeToWayAction` leaves it when its second node is undone. */
function createsDeletedWay(action: UndoableAction): boolean {
  if (action instanceof BeginWayAction) return !!action.way?.deleted;
  return action instanceof CreateEntityAction && action.entity.type === 'way' && action.entity.deleted;
}

/** Starting a way on empty map: its first node and the way (Potlatch 3 BeginWayAction). */
export class BeginWayAction extends CompositeUndoableAction {
  way: Way | null = null;

  /** Create the action; the caller adds the node and the way, and sets `way`. */
  constructor() {
    super('Begin way');
  }
}

/**
 * Add a new entity to the graph; undoing it deletes the entity (Potlatch 3 CreateEntityAction). When the entity was
 * deleted already, as a new way is after undoing its second node, the deletion changes nothing, and neither does the
 * redo: `AddNodeToWayAction` undeletes the way and links its first node back.
 */
export class CreateEntityAction extends UndoableEntityAction {
  private setCreate: (entity: Entity) => void;
  private deleteAction: UndoableAction | null = null;
  private deleteChanged = false;

  /** Create the action; `setCreate` adds the entity to the graph. */
  constructor(entity: Entity, setCreate: (entity: Entity) => void) {
    super(entity, `Create ${entity.type}`);
    this.setCreate = setCreate;
  }

  /** Add the entity, or undelete it when redone. */
  override doAction(): number {
    if (!this.deleteAction) this.setCreate(this.entity);
    else if (this.deleteChanged) this.deleteAction.undoAction();
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Delete the entity. */
  override undoAction(): number {
    if (!this.deleteAction) this.entity.removeCreated(action => { this.deleteAction = action; });
    this.deleteChanged = this.deleteAction!.doAction() === UndoableAction.SUCCESS;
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
    super(node, `Move node ${node.id}`);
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
    super(entity, value === null ? `Remove tag ${key}` : `Set tag ${key}=${value}`);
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

/**
 * Rename a tag's key, keeping its value; an empty new key deletes the tag (Potlatch 3 SetTagKeyAction). Undo brings
 * back the tags as they were, including one the new key replaced, which Potlatch 3 loses.
 */
export class RenameTagAction extends UndoableEntityAction {
  private oldKey: string;
  private newKey: string;
  private before: Record<string, string> = {};

  /** Create the action. */
  constructor(entity: Entity, oldKey: string, newKey: string) {
    super(entity, `Rename tag ${oldKey}->${newKey}`);
    this.oldKey = oldKey;
    this.newKey = newKey;
  }

  /** Move the value to the new key. */
  override doAction(): number {
    const tags = this.entity.tags;
    const value = tags[this.oldKey];
    if (this.oldKey === this.newKey || value === undefined) return UndoableAction.NO_CHANGE;
    this.before = { ...tags };
    delete tags[this.oldKey];
    if (this.newKey !== '') tags[this.newKey] = value;
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Put the tags back as they were, in their order. */
  override undoAction(): number {
    const tags = this.entity.tags;
    for (const k of Object.keys(tags)) delete tags[k];
    Object.assign(tags, this.before);
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}

/**
 * Insert a node into a way; an index of -1 appends it. With `autoDelete`, undoing the second node marks the way
 * deleted and releases its first node (Potlatch 3 AddNodeToWayAction).
 */
export class AddNodeToWayAction extends UndoableEntityAction {
  private node: Node;
  private nodeList: Node[];
  private index: number;
  private autoDelete: boolean;
  private firstNode: Node | null = null;

  /** Create the action. */
  constructor(way: Way, node: Node, nodeList: Node[], index: number, autoDelete = true) {
    super(way, `Add node ${node.id} to way ${way.id}`);
    this.node = node;
    this.nodeList = nodeList;
    this.index = index;
    this.autoDelete = autoDelete;
  }

  /** Insert the node, undeleting the way first if undoing this action deleted it. */
  override doAction(): number {
    const way = this.entity as Way;
    if (way.deleted) {
      way.setDeletedState(false);
      this.firstNode!.parents.add(way);
    }
    if (this.index === -1) this.index = this.nodeList.length;
    this.node.parents.add(this.entity as Way);
    this.nodeList.splice(this.index, 0, this.node);
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Take the node out again. A way in relations keeps its second node, as removing it from them takes more actions. */
  override undoAction(): number {
    const way = this.entity as Way;
    if (this.autoDelete && way.nodes.length === 2 && [...way.parents].some(p => p.type === 'relation')) return UndoableAction.FAIL;
    const [removed] = this.nodeList.splice(this.index, 1);
    if (!this.nodeList.includes(removed)) removed.parents.delete(way);
    this.markClean();
    if (this.autoDelete && way.nodes.length === 1) {
      way.setDeletedState(true);
      this.firstNode = way.nodes[0];
      this.firstNode.parents.delete(way);
    }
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
    super(way, `Remove node ${node.id} from way ${way.id}`);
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
    super(way, `Remove node ${nodeList[index].id} from way ${way.id}`);
    this.nodeList = nodeList;
    this.index = index;
  }

  /** Remove the node. */
  override doAction(): number {
    const way = this.entity as Way;
    const preceding = this.index > 1 ? this.nodeList[this.index - 1] : null;
    const node = this.nodeList[this.index];
    this.removed = [];
    while (this.nodeList[this.index] === node || this.nodeList[this.index] === preceding) {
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
    super(node, `Delete node ${node.id}`);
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
    this.effects!.undoAction();
    return UndoableAction.SUCCESS;
  }
}

/**
 * Delete a way, removing it from its relations. Its nodes that are left in nothing else and have no interesting
 * tags are deleted too, unless `keepNodes` is set (Potlatch 3 DeleteWayAction).
 */
export class DeleteWayAction extends UndoableEntityAction {
  private setDeleted: (deleted: boolean) => void;
  private effects: CompositeUndoableAction | null = null;
  private nodeList: Node[];
  private oldNodeList: Node[] = [];
  private keepNodes: boolean;

  /** Create the action. */
  constructor(way: Way, setDeleted: (deleted: boolean) => void, nodeList: Node[], keepNodes = false) {
    super(way, `Delete way ${way.id}`);
    this.setDeleted = setDeleted;
    this.nodeList = nodeList;
    this.keepNodes = keepNodes;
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
      if (!this.keepNodes && node.parents.size === 0 && !node.hasInterestingTags()) node.remove(this.effects.push);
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
    this.effects!.undoAction();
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
    super(relation, `Delete relation ${relation.id}`);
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
    this.effects!.undoAction();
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
    super(rel, `Add ${member.type} ${member.ref} to relation ${rel.id}`);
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
    super(rel, `Remove ${member.type} ${member.id} from relation ${rel.id}`);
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
    super(relation, `Remove member from relation ${relation.id}`);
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

/** Create a POI (Potlatch 3 CreatePOIAction). */
export class CreatePOIAction extends CompositeUndoableAction {
  node: Node | null = null;
  private create: (performAction: Perform) => Node;

  /** Create the action; `create` makes the node with the given perform function. */
  constructor(create: (performAction: Perform) => Node) {
    super('Create POI');
    this.create = create;
  }

  /** Make the node. */
  protected override build(): void {
    this.node = this.create(this.push);
  }
}

/** Move all nodes of a way that are not in `moved` yet (Potlatch 3 MoveWayAction). */
export class MoveWayAction extends CompositeUndoableAction {
  private way: Way;
  private latDelta: number;
  private lonDelta: number;
  private moved: Set<Node>;

  /** Create the action; the nodes move by minus the deltas, as in Potlatch 3. */
  constructor(way: Way, latDelta: number, lonDelta: number, moved: Set<Node>) {
    super(`Drag way ${way.id}`);
    this.way = way;
    this.latDelta = latDelta;
    this.lonDelta = lonDelta;
    this.moved = moved;
  }

  /** Move the nodes. */
  protected override build(): void {
    for (const n of this.way.nodes) {
      if (this.moved.has(n)) continue;
      n.setLatLon(n.lat - this.latDelta, n.lon - this.lonDelta, this.push);
      this.moved.add(n);
    }
  }
}

/** Reverse the order of a way's nodes (Potlatch 3 ReverseNodesAction). */
export class ReverseNodesAction extends UndoableEntityAction {
  private nodeList: Node[];

  /** Create the action. */
  constructor(way: Way, nodeList: Node[]) {
    super(way, `Reverse way ${way.id}`);
    this.nodeList = nodeList;
  }

  /** Reverse the nodes. */
  override doAction(): number {
    this.nodeList.reverse();
    this.markDirty();
    return UndoableAction.SUCCESS;
  }

  /** Reverse them back. */
  override undoAction(): number {
    this.nodeList.reverse();
    this.markClean();
    return UndoableAction.SUCCESS;
  }
}

/**
 * Put `replacement` in place of `node` in all its ways and relations, then delete `node` (Potlatch 3
 * ReplaceNodeAction). Relation members are swapped without `Relation.removeMemberByIndex`, which would delete a
 * relation whose only member is the node.
 */
export class ReplaceNodeAction extends CompositeUndoableAction {
  protected node: Node;
  replacement: Node | null;

  /** Create the action. */
  constructor(node: Node, replacement: Node | null) {
    super(`Replace node ${node.id}`);
    this.node = node;
    this.replacement = replacement;
  }

  /** Swap the node in its ways and relations, and delete it. */
  protected override build(): void {
    const replacement = this.replacement!;
    for (const way of this.node.parentWays) {
      for (let x = 0; x < way.nodes.length; x++) {
        if (way.nodes[x] !== this.node) continue;
        way.removeNodeByIndex(x, this.push);
        way.insertNode(x, replacement, this.push);
      }
    }
    for (const relation of this.node.parentRelations) {
      for (let y = 0; y < relation.members.length; y++) {
        const member = relation.members[y];
        if (member.type !== 'node' || member.ref !== this.node.id) continue;
        this.push(new RemoveMemberByIndexAction(relation, relation.members, y));
        relation.insertMember(y, { type: 'node', ref: replacement.id, role: member.role }, this.push);
      }
    }
    this.node.remove(this.push);
  }
}

/** Create a node, then put it in place of an existing one (Potlatch 3 ReplaceNodeWithNewAction). */
export class ReplaceNodeWithNewAction extends ReplaceNodeAction {
  private create: (performAction: Perform) => Node;

  /** Create the action; `create` makes the new node with the given perform function. */
  constructor(node: Node, create: (performAction: Perform) => Node) {
    super(node, null);
    this.create = create;
  }

  /** Make the new node, then swap it in. */
  protected override build(): void {
    this.replacement = this.create(this.push);
    super.build();
  }
}

/**
 * Put `node` in place of the nodes at its position, and insert it into `ways` that contain neither it nor those
 * nodes (Potlatch 3 JoinNodeAction).
 */
export class JoinNodeAction extends CompositeUndoableAction {
  private node: Node;
  private nodes: Node[];
  private ways: Way[];

  /** Create the action. */
  constructor(node: Node, nodes: Node[], ways: Way[]) {
    super(`Join node ${node.id}`);
    this.node = node;
    this.nodes = nodes;
    this.ways = ways;
  }

  /** Replace the duplicates and insert the node into the ways. */
  protected override build(): void {
    const avoidWays = this.node.parentWays;
    for (const dupe of this.nodes) {
      avoidWays.push(...dupe.parentWays);
      dupe.replaceWith(this.node, this.push);
    }
    for (const way of this.ways) if (!avoidWays.includes(way)) way.insertNodeAtClosestPosition(this.node, false, this.push);
  }
}

/** Give each other way of a junction node its own copy of the node (Potlatch 3 UnjoinNodeAction). */
export class UnjoinNodeAction extends CompositeUndoableAction {
  private node: Node;
  private selectedWay: Way;
  private create: (tags: Record<string, string>, lat: number, lon: number, performAction: Perform) => Node;

  /** Create the action; `create` makes the new nodes. */
  constructor(node: Node, selectedWay: Way, create: (tags: Record<string, string>, lat: number, lon: number, performAction: Perform) => Node) {
    super(`Unjoin node ${node.id}`);
    this.node = node;
    this.selectedWay = selectedWay;
    this.create = create;
  }

  /** Copy the node into each other way. */
  protected override build(): void {
    if (this.node.parentWays.length < 2) return;
    for (const way of this.node.parentWays) {
      if (way === this.selectedWay) continue;
      const newNode = this.create({ ...this.node.tags }, this.node.lat, this.node.lon, this.push);
      for (let i = 0; i < way.nodes.length; i++) {
        if (way.nodes[i] !== this.node) continue;
        way.removeNodeByIndex(i, this.push);
        way.insertNode(i, newNode, this.push);
      }
    }
  }
}

/** Remove consecutive repeats of a node from a way, as they are when it is found (Potlatch 3 Way.removeRepeatedNodes). */
export class RemoveRepeatedNodesAction extends CompositeUndoableAction {
  private way: Way;

  /** Create the action. */
  constructor(way: Way) {
    super(`Remove repeated nodes from ${way.id}`);
    this.way = way;
  }

  /** Remove the repeats, last first, so that the indices stay valid. */
  protected override build(): void {
    const nodes = this.way.nodes;
    for (let i = nodes.length - 1; i > 0; i--) if (nodes[i] === nodes[i - 1]) this.way.removeNodeByIndex(i, this.push);
  }
}

/**
 * Merge `source`'s tags into `dest`, put `dest` in place of `source`, delete `source`, and remove the repeats this
 * leaves in `ways` (Potlatch 3 MergeNodesAction and SelectedNode.doMergeNodes).
 */
export class MergeNodesAction extends CompositeUndoableAction {
  tagsMerged = false;
  private dest: Node;
  private source: Node;
  private ways: Way[];

  /** Create the action. */
  constructor(dest: Node, source: Node, ways: Way[]) {
    super(`Merge nodes ${dest.id} ${source.id}`);
    this.dest = dest;
    this.source = source;
    this.ways = ways;
  }

  /** Merge the tags, replace and delete the source, and remove repeats. */
  protected override build(): void {
    this.tagsMerged = this.dest.mergeTags(this.source, this.push);
    this.source.replaceWith(this.dest, this.push);
    this.source.remove(this.push);
    for (const way of this.ways) this.push(new RemoveRepeatedNodesAction(way));
  }
}

/**
 * Merge `way2` onto the end of `way1` at `toPos` (0 for the start), taking `way2` from `fromPos`: its relations, tags
 * and nodes, then delete `way2` (Potlatch 3 MergeWaysAction).
 */
export class MergeWaysAction extends CompositeUndoableAction {
  tagsMerged = false;
  relationsMerged = false;
  private way1: Way;
  private way2: Way;
  private toPos: number;
  private fromPos: number;

  /** Create the action. */
  constructor(way1: Way, way2: Way, toPos: number, fromPos: number) {
    super(`Merge ways ${way1.id} ${way2.id}`);
    this.way1 = way1;
    this.way2 = way2;
    this.toPos = toPos;
    this.fromPos = fromPos;
  }

  /** Add the merge's actions. */
  protected override build(): void {
    for (const r of this.way2.parentRelations) {
      if (r.findEntityMemberIndex(this.way1) !== -1) continue;
      r.appendMember({ type: 'way', ref: this.way1.id, role: '' }, this.push);
      this.relationsMerged = true;
    }
    this.tagsMerged = this.way1.mergeTags(this.way2, this.push);
    const nodes = this.way2.nodes;
    if (this.fromPos === 0) for (let i = 0; i < nodes.length; i++) this.way1.addToEnd(this.toPos, nodes[i], this.push);
    else for (let i = nodes.length - 1; i >= 0; i--) this.way1.addToEnd(this.toPos, nodes[i], this.push);
    this.way2.remove(this.push);
  }
}

/**
 * Split a way at a node index: a new way gets the nodes from there on, and the way's relations (except turn
 * restrictions whose via node is not in it). A turn restriction whose via node stays only in the new way loses the
 * old way (Potlatch 3 SplitWayAction). The new way goes before the old one when the route runs through the old way
 * backwards: the nearest way member before it has its last node, or else the nearest one after it has its first node.
 * Right after the same way, as in an out-and-back route, the direction is the opposite of that one's. Potlatch 3 looks
 * at every member, and so puts the new way in the wrong place in a route that passes the way's ends again.
 */
export class SplitWayAction extends CompositeUndoableAction {
  newWay: Way | null = null;
  private selectedWay: Way;
  private nodeIndex: number;
  private createWay: (tags: Record<string, string>, nodes: Node[], performAction: Perform) => Way;

  /** Create the action; `createWay` makes the new way. */
  constructor(selectedWay: Way, nodeIndex: number, createWay: (tags: Record<string, string>, nodes: Node[], performAction: Perform) => Way) {
    super(`Split way ${selectedWay.id}`);
    this.selectedWay = selectedWay;
    this.nodeIndex = nodeIndex;
    this.createWay = createWay;
  }

  /** Add the split's actions. */
  protected override build(): void {
    const way = this.selectedWay;
    const graph = (r: Relation) => r.graph;
    const viaNode = (r: Relation): Node | undefined => {
      const via = r.members.find(m => m.role === 'via');
      return via?.type === 'node' ? graph(r).nodes.get(via.ref) : undefined;
    };
    const newWay = this.createWay({ ...way.tags }, way.nodes.slice(this.nodeIndex), this.push);
    this.newWay = newWay;
    for (const o of way.memberships.reverse()) {
      if (o.relation.tags.type === 'restriction') {
        const via = viaNode(o.relation);
        if (via && !newWay.nodes.includes(via)) continue;
      }
      const members = o.relation.members;
      const first = way.nodes[0];
      const last = way.nodes[way.nodes.length - 1];
      const memberWay = (i: number) => members[i].type === 'way' ? graph(o.relation).ways.get(members[i].ref) : undefined;
      const nearest = (position: number, step: number) => {
        for (let i = position + step; i >= 0 && i < members.length; i += step) if (memberWay(i)) return i;
        return -1;
      };
      const backwards = (position: number): boolean => {
        const before = nearest(position, -1);
        const prev = before === -1 ? undefined : memberWay(before);
        if (prev === way) return !backwards(before);
        if (prev?.nodes.includes(last) && !prev.nodes.includes(first)) return true;
        if (prev?.nodes.includes(first)) return false;
        const after = nearest(position, 1);
        const next = after === -1 ? undefined : memberWay(after);
        return !!next && next !== way && next.nodes.includes(first) && !next.nodes.includes(last);
      };
      o.relation.insertMember(backwards(o.position) ? o.position : o.position + 1, { type: 'way', ref: newWay.id, role: o.role }, this.push);
    }
    way.deleteNodesFrom(this.nodeIndex + 1, this.push);
    const kept = way.nodes.slice(0, this.nodeIndex + 1);
    for (const r of way.findParentRelationsOfType('restriction')) {
      const via = viaNode(r);
      if (via && !kept.includes(via)) r.removeMember(way, this.push);
    }
  }
}
