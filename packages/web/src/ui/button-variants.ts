import { cva, type VariantProps } from 'class-variance-authority';

// Primary actions are charcoal (light in dark mode). Blue is an accent, not a second action hierarchy.
const primaryAction = 'bg-ink text-surface hover:bg-ink/90';

/** Shared recipe: an anchor and an action have the same geometry, not the same semantics. */
export const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border border-transparent font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:shrink-0 motion-reduce:transition-none',
  {
    variants: {
      variant: {
        default: primaryAction,
        primary: primaryAction,
        secondary: 'border-border-strong bg-surface text-ink hover:bg-surface-2',
        outline: 'border-border-strong bg-transparent text-ink hover:bg-surface-2',
        ghost: 'text-muted hover:bg-surface-2 hover:text-ink',
        subtle: 'bg-surface-2 text-ink hover:bg-border',
        danger: 'bg-danger text-white hover:bg-danger/90',
        link: 'h-auto rounded-none p-0 text-primary underline-offset-4 hover:underline',
      },
      size: {
        xs: 'h-7 px-2 text-xs',
        sm: 'h-8 px-3 text-[0.8125rem]',
        default: 'h-10 px-4 text-sm',
        md: 'h-9 px-3.5 text-sm',
        lg: 'h-11 px-5 text-sm',
        icon: 'h-9 w-9',
        'icon-sm': 'h-8 w-8',
      },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

export type ButtonVariants = VariantProps<typeof buttonVariants>;
