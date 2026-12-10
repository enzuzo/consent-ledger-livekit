import { Suspense, lazy } from 'react';

// LiveKit's browser code is large, so it loads only when a meeting offers live media.
const MediaStage = lazy(() => import('./MediaStage'));

export function LiveStage(props: { sessionId: string; open: boolean }) {
  return (
    <Suspense fallback={<div className="stage-empty"><p role="status">Loading live audio and video...</p></div>}>
      <MediaStage {...props} />
    </Suspense>
  );
}
