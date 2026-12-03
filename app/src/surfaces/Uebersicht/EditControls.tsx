/**
 * D180 and D201: the Übersicht's edit controls. Since D211 they live in `components/EditItem.tsx`, shared
 * with the area overview pages; this module re-exports them so the Übersicht's imports stay as they were.
 */
export { EditItem, FaceSnapshot, Ghost, VisibilityToggle, snapshotFace } from '../../components/EditItem';
export type { EditItemProps } from '../../components/EditItem';
