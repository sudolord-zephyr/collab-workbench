import { InkScene } from './InkScene';
import { useInk } from '../lib/appearance';
import React, { useSyncExternalStore } from 'react';
import { motionOn } from '../lib/flux';
import still from '../assets/orbit-still.png';
import loop from '../assets/orbit-loop.gif';

function subscribe(change: () => void) {
  window.addEventListener('fluxchange', change);
  document.addEventListener('visibilitychange', change);
  return () => {
    window.removeEventListener('fluxchange', change);
    document.removeEventListener('visibilitychange', change);
  };
}

function canAnimate() {
  return motionOn() && document.visibilityState === 'visible';
}

// Leave the first frame underneath while the GIF loads. Unmount the animation
// when the sidebar is closed, the tab is hidden or motion is disabled.
export const ChatOrbit = React.memo(function ChatOrbit({ visible }: { visible: boolean }) {
  const moving = useSyncExternalStore(subscribe, canAnimate);
  if (useInk()) return visible ? <InkScene variant="cliff"/> : null;
  return <div className="orbit-sky chat-orbit" aria-hidden="true">
    <img src={still} alt="" width="480" height="400" decoding="async" draggable={false} />
    {visible && moving && <img className="chat-orbit-loop" src={loop} alt=""
      width="480" height="400" decoding="async" draggable={false} />}
    <div className="orbit-light" />
  </div>;
});
