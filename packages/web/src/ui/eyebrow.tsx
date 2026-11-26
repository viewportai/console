import type { HTMLAttributes } from 'react';
import { cn } from './cn';

export function Eyebrow({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('text-xs font-medium tracking-[0.08em] text-muted', className)} {...props} />;
}
