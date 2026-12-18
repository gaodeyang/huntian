import React from 'react';

import { cn } from '@/lib/utils';

interface AppLogoProps {
  className?: string;
}

/**
 * Huntian brand mark. The artwork is a transparent raster, so the box keeps
 * the mark's own aspect ratio instead of stretching it.
 */
export const AppLogo: React.FC<AppLogoProps> = ({ className }) => (
  <img
    src="/brand/mark.png"
    alt=""
    aria-hidden="true"
    draggable={false}
    className={cn("huntian-brand-mark object-contain", className)}
  />
);

export default AppLogo;
