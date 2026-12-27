/** Route entry of `/prices` (D324): the page «Preise», its first view «Preisauskunft». */
import { useWorkspaceId } from '../../app/workspace';
import { NoWorkspaceState } from '../../components/states';
import { PriceWorkspace } from './PriceWorkspace';

export function PricesSurface() {
  const workspaceId = useWorkspaceId();
  return workspaceId === null ? <NoWorkspaceState /> : <PriceWorkspace key={workspaceId} workspaceId={workspaceId} />;
}

export default PricesSurface;
