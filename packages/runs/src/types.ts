import type { NodeId } from '@wh/contracts'

/** 层级名：父节点 id；根层固定 `root`。 */
export type LevelId = string

export const levelOfNode = (parent: NodeId | undefined): LevelId => parent ?? 'root'
