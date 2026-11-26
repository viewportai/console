import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from './cn';

const panelVariants = cva('rounded-lg border border-border', {
  variants: {
    tone: { default: 'bg-surface text-ink', muted: 'bg-surface-2 text-ink', contrast: 'bg-ink text-surface' },
    padding: { none: '', sm: 'p-4', md: 'p-6', lg: 'p-8' },
  },
  defaultVariants: { tone: 'default', padding: 'none' },
});

export interface PanelProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof panelVariants> {}

export function Panel({ className, tone, padding, ...props }: PanelProps) {
  return <div className={cn(panelVariants({ tone, padding }), className)} {...props} />;
}
