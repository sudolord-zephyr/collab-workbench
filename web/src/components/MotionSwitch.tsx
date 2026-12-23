import React from 'react';
import { motionOn, toggleMotion } from '../lib/flux';

export function MotionSwitch({compact=false}:{compact?:boolean}){
  const [on,set]=React.useState(motionOn);
  const [reduced,setReduced]=React.useState(false);
  React.useEffect(()=>{
    const sync=()=>{set(motionOn());setReduced(matchMedia('(prefers-reduced-motion: reduce)').matches)};
    sync();
    window.addEventListener('fluxchange',sync);
    return ()=>window.removeEventListener('fluxchange',sync);
  },[]);
  const label=reduced?'已跟随系统减少动态效果':on?'关闭流光动效':'开启流光动效';
  return <button className={'wb-icon motion-switch'+(compact?' compact':'')} type="button" aria-label="流光动效"
    aria-pressed={on} disabled={reduced} title={label} onClick={toggleMotion}>
    <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
      <path d="m10 3 1.2 5.4a2 2 0 0 0 1.5 1.5L18 11l-5.3 1.2a2 2 0 0 0-1.5 1.5L10 19l-1.2-5.3a2 2 0 0 0-1.5-1.5L2 11l5.3-1.1a2 2 0 0 0 1.5-1.5Z"/>
      <path d="M19 1v6m-3-3h6M19 15v7m-3.5-3.5h7"/>
      {!on&&<path d="M3 2 22 21"/>}
    </svg>{compact && (reduced?'已减少动态效果':label)}
  </button>;
}
