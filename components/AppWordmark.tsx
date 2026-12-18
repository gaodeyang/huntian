import React from 'react';

interface AppWordmarkProps {
  accessibleLabel?: string;
  className?: string;
}

const WORDMARK_MASK = "url(/brand/wordmark-mask.png)";

/**
 * 浑天 wordmark cut from the brand lockup. The artwork ships as an alpha
 * silhouette that is masked onto the theme foreground colour, so it stays
 * legible in both the light and the dark theme.
 */
export const AppWordmark: React.FC<AppWordmarkProps> = ({ accessibleLabel, className }) => (
  <svg
    aria-hidden={accessibleLabel ? undefined : true}
    aria-label={accessibleLabel}
    role={accessibleLabel ? "img" : undefined}
    className={className}
    fill="currentColor"
    focusable="false"
    viewBox="0 0 207 91"
    xmlns="http://www.w3.org/2000/svg"
    style={{
      WebkitMaskImage: WORDMARK_MASK,
      maskImage: WORDMARK_MASK,
      WebkitMaskPosition: "center",
      maskPosition: "center",
      WebkitMaskRepeat: "no-repeat",
      maskRepeat: "no-repeat",
      WebkitMaskSize: "contain",
      maskSize: "contain",
    }}
  >
    <rect x="0" y="0" width="207" height="91" />
  </svg>
);

export default AppWordmark;
