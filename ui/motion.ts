import { animate } from 'motion/mini';

const reduced = matchMedia('(prefers-reduced-motion: reduce)');

/** Enter only on an explicit navigation or open. Polling never moves a page. */
export function enter(node: HTMLElement, side = false) {
  if (reduced.matches || !node.animate) return;
  animate(node, {
    opacity: [side ? .65 : .4, 1],
    transform: [side ? 'translateX(48px)' : 'translateY(5px)', 'none'],
  }, { duration: side ? .26 : .18, ease: [.2, .75, .25, 1] });
}
