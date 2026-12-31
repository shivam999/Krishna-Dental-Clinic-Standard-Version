import { CLINIC_INFO, getValidSocialLinks, type SocialLink } from '../data/clinic';
import { SocialBrandIcon } from './SocialBrandIcon';

interface SocialLinksProps {
  variant: 'light' | 'dark';
  className?: string;
}

export function SocialLinks({ variant, className = '' }: SocialLinksProps) {
  const validLinks = getValidSocialLinks();

  if (validLinks.length === 0) return null;

  const baseLinkClasses =
    variant === 'light'
      ? 'glass-sheen social-btn-interactive inline-flex items-center justify-center w-11 h-11 min-w-[44px] min-h-[44px] rounded-full social-btn-surface shrink-0'
      : 'glass-sheen social-btn-interactive inline-flex items-center justify-center w-11 h-11 min-w-[44px] min-h-[44px] rounded-full social-btn-hero shrink-0';

  return (
    <div className={`flex flex-wrap items-center gap-2.5 ${className}`.trim()}>
      {validLinks.map((link) => {
        return (
          <a
            key={link.id}
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${CLINIC_INFO.clinicName} on ${link.label} (opens in a new tab)`}
            className={baseLinkClasses}
          >
            <SocialBrandIcon id={link.id} className="w-[18px] h-[18px] shrink-0" />
          </a>
        );
      })}
    </div>
  );
}
