import { useInk, toggleArt } from '../lib/appearance';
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
  const ink = useInk();
  const change = ink ? '切换至星环主题' : '切换至墨金主题';
  return <>
    <button type="button" className={'wb-icon art-switch'+(compact?' compact':'')} onClick={toggleArt}
      aria-label={change} title={change}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinejoin="round" strokeLinecap="round" strokeWidth="1.65" aria-hidden="true">
        <path d="M9 14 18.6 3.1a1.7 1.7 0 0 1 2.4 2.4L10.5 16M9 14c-4.4-1.6-3.8 4-6.9 5.7 3.6 1.8 9.9.7 8.4-3.7L9 14Z"/>
        <path d="m14.4 8.1 2 2M15 20H22"/>
      </svg>{compact && change}
    </button>
    <button className={'wb-icon motion-switch'+(compact?' compact':'')} type="button" aria-label="流光动效"
    aria-pressed={on} disabled={reduced} title={label} onClick={toggleMotion}>
    <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
      <path d="m10 3 1.2 5.4a2 2 0 0 0 1.5 1.5L18 11l-5.3 1.2a2 2 0 0 0-1.5 1.5L10 19l-1.2-5.3a2 2 0 0 0-1.5-1.5L2 11l5.3-1.1a2 2 0 0 0 1.5-1.5Z"/>
      <path d="M19 1v6m-3-3h6M19 15v7m-3.5-3.5h7"/>
      {!on&&<path d="M3 2 22 21"/>}
    </svg>{compact && (reduced?'已减少动态效果':label)}
  </button>
  </>;
}
