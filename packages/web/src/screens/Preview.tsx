import { PreviewPane } from '../components/preview/PreviewPane';

export function Preview({ projectId }: { readonly projectId: string }) {
  return <PreviewPane projectId={projectId} />;
}
