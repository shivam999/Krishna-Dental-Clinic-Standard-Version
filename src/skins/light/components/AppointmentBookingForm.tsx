import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Coffee,
  Copy,
  Download,
  Lock,
  Mail,
  MapPin,
  MessageCircle,
  Phone,
} from 'lucide-react';
import {
  INDIAN_STATES,
  OTHER_VISIT_REASON,
  PATIENT_GENDERS,
  VISIT_REASONS,
  type BookingRequest,
} from '../../../data/clinic';
import { downloadAppointmentPdf } from '../../../utils/appointmentPdf';
import {
  MAX_PATIENT_EMAIL_LENGTH,
  validateAndNormalizeOptionalEmail,
} from '../../../utils/emailValidation';
import { detectIndianStateLocal, resolveIndianState } from '../../../utils/indianPlaceState';
import {
  fetchBookedSlotsForDate,
  type ClinicNotificationResult,
  type CreateServerBookingResponse,
  type WhatsAppBookingResult,
} from '../../../utils/bookingsApi';
import {
  WEEKDAY_LABELS,
  formatIsoToDisplay,
  getBookedMinutesForDate,
  getLocalTodayIso,
  getMaxBookingDateIso,
  getSessionGroupsForDate,
  getTimeValidationError,
  isDateSunday,
  parseFlexibleDateToIso,
  validatePartialDateInput,
  type SessionGroup,
  type SessionSlot,
} from '../../../utils/bookingSchedule';
import { DropdownSearchBar } from './DropdownSearchBar';
import { UpwardPopover } from './UpwardPopover';
import { UpwardSelect } from './UpwardSelect';

function findNextEnabledOptionIndex<T extends { disabled?: boolean }>(
  items: readonly T[],
  startIndex: number,
  step: 1 | -1,
): number {
  if (items.length === 0) return -1;
  for (let offset = 0; offset < items.length; offset += 1) {
    const idx = (startIndex + offset * step + items.length * 2) % items.length;
    if (!items[idx]?.disabled) return idx;
  }
  return -1;
}

export interface AppointmentBookingFormProps {
  variant: 'page' | 'modal';
  savedBookings: BookingRequest[];
  onSubmitBooking: (
    booking: Omit<BookingRequest, 'id' | 'createdAt'>,
  ) => Promise<CreateServerBookingResponse>;
  initialReason?: string;
  nameInputRef?: RefObject<HTMLInputElement | null>;
  onClose?: () => void;
  onSubmenuDismissed?: () => void;
  onConfirmedChange?: (confirmed: BookingRequest | null) => void;
}

function isEventInsideElement(el: HTMLElement | null, event: Event): boolean {
  if (!el) return false;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.length > 0) return path.includes(el);
  return event.target instanceof Node ? el.contains(event.target) : false;
}

function isEventInsidePopover(popoverId: string, event: Event): boolean {
  const popoverEl = document.querySelector(`[data-upward-popover="${popoverId}"]`);
  if (!popoverEl) return false;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.length > 0) return path.includes(popoverEl);
  return event.target instanceof Node ? popoverEl.contains(event.target) : false;
}

export function AppointmentBookingForm({
  variant,
  savedBookings,
  onSubmitBooking,
  initialReason,
  nameInputRef,
  onClose,
  onSubmenuDismissed,
  onConfirmedChange,
}: AppointmentBookingFormProps) {
  const isModal = variant === 'modal';
  const instanceId = useId().replace(/:/g, '');
  const idPrefix = `${isModal ? 'quick' : 'page'}-${instanceId}-`;

  const [now, setNow] = useState(() => new Date());
  const todayStr = getLocalTodayIso(now);
  const maxDateStr = getMaxBookingDateIso(now);
  const maxDateDisplay = formatIsoToDisplay(maxDateStr);

  const [patientName, setPatientName] = useState('');
  const [nameInputError, setNameInputError] = useState<string | null>(null);
  const [patientAge, setPatientAge] = useState('');
  const [ageInputError, setAgeInputError] = useState<string | null>(null);
  const [patientGender, setPatientGender] = useState('');
  const [genderInputError, setGenderInputError] = useState<string | null>(null);
  const [patientPhone, setPatientPhone] = useState('');
  const [phoneInputError, setPhoneInputError] = useState<string | null>(null);
  const [patientEmail, setPatientEmail] = useState('');
  const [emailInputError, setEmailInputError] = useState<string | null>(null);
  const [patientCity, setPatientCity] = useState('');
  const [cityInputError, setCityInputError] = useState<string | null>(null);
  const [patientState, setPatientState] = useState('Andhra Pradesh');
  const [stateInputError, setStateInputError] = useState<string | null>(null);

  const [visitReason, setVisitReason] = useState(initialReason || VISIT_REASONS[0]);
  const [customReason, setCustomReason] = useState('');
  const [customReasonInputError, setCustomReasonInputError] = useState<string | null>(null);
  const [isReasonLocked, setIsReasonLocked] = useState(Boolean(initialReason));
  const [reasonMenuOpen, setReasonMenuOpen] = useState(false);

  const [visitDate, setVisitDate] = useState(() => getLocalTodayIso());
  const [dateText, setDateText] = useState(() => formatIsoToDisplay(getLocalTodayIso()));
  const [dateInputError, setDateInputError] = useState<string | null>(null);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const d = new Date();
    return { year: d.getFullYear(), month: d.getMonth() };
  });

  const [selectedSessionId, setSelectedSessionId] = useState<'morning' | 'afternoon' | 'evening'>(
    'morning',
  );
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [reasonSearch, setReasonSearch] = useState('');
  const [sessionSearch, setSessionSearch] = useState('');
  const [activeReasonIndex, setActiveReasonIndex] = useState(-1);
  const [activeSessionIndex, setActiveSessionIndex] = useState(-1);
  const [sessionInputError, setSessionInputError] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [serverBookedMinutes, setServerBookedMinutes] = useState<number[]>([]);
  const [confirmedBooking, setConfirmedBooking] = useState<BookingRequest | null>(null);
  const [clinicNotification, setClinicNotification] = useState<ClinicNotificationResult | null>(
    null,
  );
  const [whatsappResult, setWhatsappResult] = useState<WhatsAppBookingResult | null>(null);
  const [copiedPdfLink, setCopiedPdfLink] = useState(false);

  const localNameInputRef = useRef<HTMLInputElement | null>(null);
  const phoneInputRef = useRef<HTMLInputElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const ageInputRef = useRef<HTMLInputElement>(null);
  const genderButtonRef = useRef<HTMLButtonElement>(null);
  const cityInputRef = useRef<HTMLInputElement>(null);
  const stateButtonRef = useRef<HTMLButtonElement>(null);
  const customReasonInputRef = useRef<HTMLInputElement>(null);
  const reasonButtonRef = useRef<HTMLButtonElement>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);
  const calendarButtonRef = useRef<HTMLButtonElement>(null);
  const sessionButtonRef = useRef<HTMLButtonElement>(null);
  const dateFieldRef = useRef<HTMLDivElement>(null);
  const reasonFieldRef = useRef<HTMLDivElement>(null);
  const reasonLabelRef = useRef<HTMLLabelElement>(null);
  const reasonListRef = useRef<HTMLDivElement>(null);
  const selectedReasonOptionRef = useRef<HTMLButtonElement>(null);
  const reasonOptionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const sessionFieldRef = useRef<HTMLDivElement>(null);
  const sessionOptionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const setNameInputEl = (el: HTMLInputElement | null) => {
    localNameInputRef.current = el;
    if (nameInputRef && 'current' in nameInputRef) {
      (nameInputRef as { current: HTMLInputElement | null }).current = el;
    }
  };

  const focusInvalidField = (el: HTMLElement | null) => {
    if (!el) return;
    el.scrollIntoView?.({ block: 'nearest' });
    el.focus({ preventScroll: true });
  };

  const calendarPopoverId = `${idPrefix}visit-date-calendar`;
  const reasonPopoverId = `${idPrefix}visit-reason-listbox`;
  const sessionPopoverId = `${idPrefix}visit-session-listbox`;

  useEffect(() => {
    const trimmed = patientCity.trim();
    if (trimmed.length < 2) return;

    const localMatch = detectIndianStateLocal(trimmed);
    if (localMatch) {
      setPatientState(localMatch);
      return;
    }

    if (trimmed.length < 3) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void resolveIndianState(trimmed, controller.signal).then((resolved) => {
        if (resolved && !controller.signal.aborted) {
          setPatientState(resolved);
        }
      });
    }, 350);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [patientCity]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(new Date());
    }, 30000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!reasonMenuOpen) {
      setReasonSearch('');
      setActiveReasonIndex(-1);
    }
  }, [reasonMenuOpen]);

  useEffect(() => {
    if (!sessionMenuOpen) {
      setSessionSearch('');
      setActiveSessionIndex(-1);
    }
  }, [sessionMenuOpen]);

  useEffect(() => {
    if (!reasonMenuOpen || activeReasonIndex < 0) return;
    reasonOptionRefs.current[activeReasonIndex]?.scrollIntoView({ block: 'nearest' });
  }, [reasonMenuOpen, activeReasonIndex]);

  useEffect(() => {
    if (!sessionMenuOpen || activeSessionIndex < 0) return;
    sessionOptionRefs.current[activeSessionIndex]?.scrollIntoView({ block: 'nearest' });
  }, [sessionMenuOpen, activeSessionIndex]);

  useEffect(() => {
    if (initialReason) {
      setVisitReason(initialReason);
      setCustomReason('');
      setIsReasonLocked(true);
      setReasonMenuOpen(false);
    } else {
      setIsReasonLocked(false);
    }
  }, [initialReason]);

  useEffect(() => {
    onConfirmedChange?.(confirmedBooking);
  }, [confirmedBooking, onConfirmedChange]);

  // Center selected reason option when menu opens
  useEffect(() => {
    if (!reasonMenuOpen) return;
    const rafId = window.requestAnimationFrame(() => {
      const listEl = reasonListRef.current;
      const itemEl = selectedReasonOptionRef.current;
      if (listEl && itemEl) {
        const itemTop = itemEl.offsetTop;
        const itemBottom = itemTop + itemEl.offsetHeight;
        if (itemTop < listEl.scrollTop || itemBottom > listEl.scrollTop + listEl.clientHeight) {
          listEl.scrollTop = Math.max(0, itemTop - (listEl.clientHeight - itemEl.offsetHeight) / 2);
        }
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [reasonMenuOpen]);

  // Focus active or first enabled control inside Calendar popover on desktop open
  useEffect(() => {
    if (!calendarOpen) return;
    const isCoarsePointer =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    if (isCoarsePointer) return;

    const rafId = window.requestAnimationFrame(() => {
      const popoverEl = document.querySelector<HTMLElement>(
        `[data-upward-popover="${calendarPopoverId}"]`,
      );
      if (!popoverEl) return;
      const focusTarget = popoverEl.querySelector<HTMLElement>(
        'button[aria-pressed="true"]:not(:disabled), button:not(:disabled)',
      );
      focusTarget?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [calendarOpen, calendarPopoverId]);

  // Unified outside-click, Escape, and blur handler for all form popovers
  useEffect(() => {
    const anyMenuOpen = calendarOpen || reasonMenuOpen || sessionMenuOpen;
    if (!anyMenuOpen && !isModal) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (reasonMenuOpen) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        reasonButtonRef.current?.focus({ preventScroll: true });
        setReasonMenuOpen(false);
        onSubmenuDismissed?.();
      } else if (sessionMenuOpen) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        sessionButtonRef.current?.focus({ preventScroll: true });
        setSessionMenuOpen(false);
        onSubmenuDismissed?.();
      } else if (calendarOpen) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        calendarButtonRef.current?.focus({ preventScroll: true });
        setCalendarOpen(false);
        onSubmenuDismissed?.();
      } else if (isModal) {
        event.preventDefault();
        onClose?.();
      }
    };

    const handleOutsideEvent = (event: Event) => {
      let dismissed = false;
      if (
        calendarOpen &&
        !isEventInsideElement(dateFieldRef.current, event) &&
        !isEventInsidePopover(calendarPopoverId, event)
      ) {
        setCalendarOpen(false);
        dismissed = true;
      }
      if (
        reasonMenuOpen &&
        !isEventInsideElement(reasonFieldRef.current, event) &&
        !isEventInsideElement(reasonLabelRef.current, event) &&
        !isEventInsidePopover(reasonPopoverId, event)
      ) {
        setReasonMenuOpen(false);
        dismissed = true;
      }
      if (
        sessionMenuOpen &&
        !isEventInsideElement(sessionFieldRef.current, event) &&
        !isEventInsidePopover(sessionPopoverId, event)
      ) {
        setSessionMenuOpen(false);
        dismissed = true;
      }
      if (dismissed) {
        onSubmenuDismissed?.();
      }
    };

    const closeAllMenus = () => {
      setCalendarOpen(false);
      setReasonMenuOpen(false);
      setSessionMenuOpen(false);
    };

    const handleVisibilityChange = () => {
      if (document.hidden) closeAllMenus();
    };

    document.addEventListener('keydown', handleKeyDown);
    if (anyMenuOpen) {
      window.addEventListener('pointerdown', handleOutsideEvent, true);
      window.addEventListener('mousedown', handleOutsideEvent, true);
      window.addEventListener('touchstart', handleOutsideEvent, true);
      window.addEventListener('focusin', handleOutsideEvent, true);
      window.addEventListener('blur', closeAllMenus);
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('pointerdown', handleOutsideEvent, true);
      window.removeEventListener('mousedown', handleOutsideEvent, true);
      window.removeEventListener('touchstart', handleOutsideEvent, true);
      window.removeEventListener('focusin', handleOutsideEvent, true);
      window.removeEventListener('blur', closeAllMenus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    calendarOpen,
    reasonMenuOpen,
    sessionMenuOpen,
    isModal,
    onClose,
    onSubmenuDismissed,
    calendarPopoverId,
    reasonPopoverId,
    sessionPopoverId,
  ]);

  const isSundaySelected = isDateSunday(visitDate);
  const isPastDateSelected = Boolean(visitDate && visitDate < todayStr);
  const isBeyondBookingWindow = Boolean(visitDate && visitDate > maxDateStr);
  const isInvalidDateWindow = !visitDate || isPastDateSelected || isBeyondBookingWindow;
  const sessionGroups = getSessionGroupsForDate(isSundaySelected);
  const allSlotsForDate = sessionGroups.flatMap((group) => group.slots);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  useEffect(() => {
    if (!visitDate || isInvalidDateWindow) {
      setServerBookedMinutes([]);
      return;
    }
    const controller = new AbortController();
    void fetchBookedSlotsForDate(visitDate, controller.signal).then((slots) => {
      if (slots && !controller.signal.aborted) {
        setServerBookedMinutes(slots);
      }
    });
    return () => controller.abort();
  }, [visitDate, isInvalidDateWindow]);

  const localBookedMinutes = getBookedMinutesForDate(savedBookings, visitDate);
  const bookedMinutesForDate = Array.from(new Set([...serverBookedMinutes, ...localBookedMinutes]));

  const isSlotBooked = (slot: SessionSlot): boolean =>
    bookedMinutesForDate.some((mins) => mins >= slot.startMinutes && mins < slot.endMinutes);

  const isSlotPassed = (slot: SessionSlot): boolean =>
    visitDate === todayStr && slot.startMinutes <= currentMinutes;

  const availableSlotCount = isInvalidDateWindow
    ? 0
    : allSlotsForDate.filter((slot) => !isSlotBooked(slot) && !isSlotPassed(slot)).length;

  const activeSessionGroup =
    sessionGroups.find((group) => group.id === selectedSessionId) || sessionGroups[0];

  const isSessionPassed = (group: SessionGroup): boolean =>
    !isInvalidDateWindow &&
    group.slots.length > 0 &&
    group.slots.every((slot) => isSlotPassed(slot));

  const activeSessionPassed = isSessionPassed(activeSessionGroup);
  const proposedAssignedSlot = isInvalidDateWindow
    ? null
    : activeSessionGroup.slots.find((slot) => !isSlotBooked(slot) && !isSlotPassed(slot)) ?? null;

  useEffect(() => {
    const groups = getSessionGroupsForDate(isDateSunday(visitDate));
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const bookedMins = bookedMinutesForDate;

    const hasOpenSlot = (group: SessionGroup) =>
      group.slots.some(
        (slot) =>
          !bookedMins.some((m) => m >= slot.startMinutes && m < slot.endMinutes) &&
          !(visitDate === todayStr && slot.startMinutes <= nowMins),
      );

    const currentGroup = groups.find((group) => group.id === selectedSessionId);
    if (!currentGroup || !hasOpenSlot(currentGroup)) {
      const firstOpen = groups.find(hasOpenSlot) || groups[0];
      if (firstOpen && firstOpen.id !== selectedSessionId) {
        setSelectedSessionId(firstOpen.id);
      }
    }
  }, [visitDate, serverBookedMinutes]);

  const timeValidationError = getTimeValidationError({
    visitDate,
    isPastDateSelected,
    isBeyondBookingWindow,
    maxDateDisplay,
    availableSlotCount,
    slotInputError: sessionInputError,
  });

  const reasonOptions = useMemo(
    () =>
      initialReason && !VISIT_REASONS.includes(initialReason)
        ? [initialReason, ...VISIT_REASONS]
        : VISIT_REASONS,
    [initialReason],
  );

  const filterReasonsList = (rawQuery: string): readonly string[] => {
    const q = rawQuery.trim().toLowerCase();
    if (!q) return reasonOptions;
    return [
      ...reasonOptions.filter((r) => r.toLowerCase().startsWith(q)),
      ...reasonOptions.filter(
        (r) => !r.toLowerCase().startsWith(q) && r.toLowerCase().includes(q),
      ),
    ];
  };

  const filteredReasons = useMemo(
    () => filterReasonsList(reasonSearch),
    [reasonOptions, reasonSearch],
  );

  const activeReasonOptionId =
    reasonMenuOpen && activeReasonIndex >= 0 && activeReasonIndex < filteredReasons.length
      ? `${reasonPopoverId}-opt-${activeReasonIndex}`
      : undefined;

  const selectReasonOption = (reason: string) => {
    setVisitReason(reason);
    if (reason !== OTHER_VISIT_REASON) {
      setCustomReason('');
      setCustomReasonInputError(null);
    }
    reasonButtonRef.current?.focus({ preventScroll: true });
    setReasonMenuOpen(false);
  };

  const handleReasonNavigationKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (isReasonLocked) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!reasonMenuOpen) {
        setCalendarOpen(false);
        setSessionMenuOpen(false);
        setReasonMenuOpen(true);
        const selectedIdx = filteredReasons.indexOf(visitReason);
        setActiveReasonIndex(selectedIdx >= 0 ? selectedIdx : filteredReasons.length > 0 ? 0 : -1);
        return;
      }
      if (filteredReasons.length === 0) return;
      setActiveReasonIndex((prev) =>
        prev < 0 ? 0 : (prev + 1) % filteredReasons.length,
      );
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!reasonMenuOpen) {
        setCalendarOpen(false);
        setSessionMenuOpen(false);
        setReasonMenuOpen(true);
        const selectedIdx = filteredReasons.indexOf(visitReason);
        setActiveReasonIndex(
          selectedIdx >= 0 ? selectedIdx : Math.max(0, filteredReasons.length - 1),
        );
        return;
      }
      if (filteredReasons.length === 0) return;
      setActiveReasonIndex((prev) =>
        prev <= 0 ? filteredReasons.length - 1 : prev - 1,
      );
    } else if (event.key === 'Home' && reasonMenuOpen) {
      if (filteredReasons.length === 0) return;
      event.preventDefault();
      setActiveReasonIndex(0);
    } else if (event.key === 'End' && reasonMenuOpen) {
      if (filteredReasons.length === 0) return;
      event.preventDefault();
      setActiveReasonIndex(filteredReasons.length - 1);
    } else if (event.key === 'Enter' && reasonMenuOpen) {
      event.preventDefault();
      if (filteredReasons.length === 0) return;
      const targetIndex =
        activeReasonIndex >= 0 && activeReasonIndex < filteredReasons.length
          ? activeReasonIndex
          : 0;
      selectReasonOption(filteredReasons[targetIndex]);
    }
  };

  const filterSessionEntries = (rawQuery: string) => {
    const q = rawQuery.trim().toLowerCase();
    const allSessionKeys = ['morning', 'afternoon', 'evening'] as const;
    return allSessionKeys
      .map((sessionKey) => {
        const group = sessionGroups.find((g) => g.id === sessionKey);
        const isSundayClosedEvening = !group && sessionKey === 'evening';
        const openCount = group
          ? group.slots.filter((slot) => !isSlotBooked(slot) && !isSlotPassed(slot)).length
          : 0;
        const allPassed = Boolean(group && isSessionPassed(group));
        const labelTitle =
          sessionKey === 'morning'
            ? 'Morning'
            : sessionKey === 'afternoon'
              ? 'Afternoon'
              : 'Evening';
        return {
          key: sessionKey,
          group,
          disabled: isSundayClosedEvening,
          openCount,
          allPassed,
          labelTitle,
        };
      })
      .filter((entry) => {
        if (!q) return true;
        const hours = entry.group ? entry.group.hoursLabel : 'Closed on Sundays';
        return `${entry.labelTitle} ${hours}`.toLowerCase().includes(q);
      });
  };

  const filteredSessionEntries = filterSessionEntries(sessionSearch);

  const activeSessionOptionId =
    sessionMenuOpen &&
    activeSessionIndex >= 0 &&
    activeSessionIndex < filteredSessionEntries.length &&
    !filteredSessionEntries[activeSessionIndex]?.disabled
      ? `${sessionPopoverId}-opt-${activeSessionIndex}`
      : undefined;

  const selectSessionEntry = (sessionKey: 'morning' | 'afternoon' | 'evening', disabled: boolean) => {
    if (disabled) return;
    setSelectedSessionId(sessionKey);
    setSessionInputError(null);
    setFormError(null);
    sessionButtonRef.current?.focus({ preventScroll: true });
    setSessionMenuOpen(false);
  };

  const handleSessionNavigationKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (isInvalidDateWindow) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!sessionMenuOpen) {
        setCalendarOpen(false);
        setReasonMenuOpen(false);
        setSessionMenuOpen(true);
        const selectedIdx = filteredSessionEntries.findIndex(
          (entry) => entry.key === activeSessionGroup.id && !entry.disabled,
        );
        setActiveSessionIndex(
          selectedIdx >= 0
            ? selectedIdx
            : findNextEnabledOptionIndex(filteredSessionEntries, 0, 1),
        );
        return;
      }
      const next =
        activeSessionIndex < 0
          ? findNextEnabledOptionIndex(filteredSessionEntries, 0, 1)
          : findNextEnabledOptionIndex(filteredSessionEntries, activeSessionIndex + 1, 1);
      setActiveSessionIndex(next);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!sessionMenuOpen) {
        setCalendarOpen(false);
        setReasonMenuOpen(false);
        setSessionMenuOpen(true);
        const selectedIdx = filteredSessionEntries.findIndex(
          (entry) => entry.key === activeSessionGroup.id && !entry.disabled,
        );
        setActiveSessionIndex(
          selectedIdx >= 0
            ? selectedIdx
            : findNextEnabledOptionIndex(
                filteredSessionEntries,
                filteredSessionEntries.length - 1,
                -1,
              ),
        );
        return;
      }
      const prev =
        activeSessionIndex < 0
          ? findNextEnabledOptionIndex(
              filteredSessionEntries,
              filteredSessionEntries.length - 1,
              -1,
            )
          : findNextEnabledOptionIndex(filteredSessionEntries, activeSessionIndex - 1, -1);
      setActiveSessionIndex(prev);
    } else if (event.key === 'Home' && sessionMenuOpen) {
      event.preventDefault();
      setActiveSessionIndex(findNextEnabledOptionIndex(filteredSessionEntries, 0, 1));
    } else if (event.key === 'End' && sessionMenuOpen) {
      event.preventDefault();
      setActiveSessionIndex(
        findNextEnabledOptionIndex(
          filteredSessionEntries,
          filteredSessionEntries.length - 1,
          -1,
        ),
      );
    } else if (event.key === 'Enter' && sessionMenuOpen) {
      event.preventDefault();
      const targetIndex =
        activeSessionIndex >= 0 &&
        activeSessionIndex < filteredSessionEntries.length &&
        !filteredSessionEntries[activeSessionIndex]?.disabled
          ? activeSessionIndex
          : findNextEnabledOptionIndex(filteredSessionEntries, 0, 1);
      if (targetIndex >= 0) {
        const entry = filteredSessionEntries[targetIndex];
        selectSessionEntry(entry.key, entry.disabled);
      }
    }
  };

  const resetForm = () => {
    const freshNow = new Date();
    const freshToday = getLocalTodayIso(freshNow);
    const freshGroups = getSessionGroupsForDate(isDateSunday(freshToday));
    const freshNowMins = freshNow.getHours() * 60 + freshNow.getMinutes();
    const freshBookedMins = getBookedMinutesForDate(savedBookings, freshToday);
    const firstOpenGroup =
      freshGroups.find((group) =>
        group.slots.some(
          (slot) =>
            !freshBookedMins.some((m) => m >= slot.startMinutes && m < slot.endMinutes) &&
            slot.startMinutes > freshNowMins,
        ),
      ) || freshGroups[0];

    setNow(freshNow);
    setPatientName('');
    setNameInputError(null);
    setPatientAge('');
    setAgeInputError(null);
    setPatientGender('');
    setGenderInputError(null);
    setPatientPhone('');
    setPhoneInputError(null);
    setPatientEmail('');
    setEmailInputError(null);
    setPatientCity('');
    setCityInputError(null);
    setPatientState('Andhra Pradesh');
    setStateInputError(null);
    setVisitReason(initialReason || VISIT_REASONS[0]);
    setCustomReason('');
    setCustomReasonInputError(null);
    setReasonMenuOpen(false);
    setVisitDate(freshToday);
    setDateText(formatIsoToDisplay(freshToday));
    setDateInputError(null);
    setCalendarOpen(false);
    setCalendarMonth({ year: freshNow.getFullYear(), month: freshNow.getMonth() });
    setSelectedSessionId(firstOpenGroup.id);
    setSessionMenuOpen(false);
    setSessionInputError(null);
    setNotes('');
    setFormError(null);
    setConfirmedBooking(null);
    setClinicNotification(null);
    setWhatsappResult(null);
    setCopiedPdfLink(false);
    void fetchBookedSlotsForDate(freshToday).then((slots) => {
      if (slots) setServerBookedMinutes(slots);
    });
  };

  const handleDateTextChange = (raw: string) => {
    const isSingleCharDelete = raw.length === dateText.length - 1;
    if (raw !== '' && !isSingleCharDelete) {
      const check = validatePartialDateInput(raw);
      if (!check.allowed) {
        if (check.error) setDateInputError(check.error);
        return;
      }
    }

    setDateText(raw);
    setDateInputError(null);
    const trimmed = raw.trim();
    if (!trimmed) {
      setVisitDate('');
      return;
    }

    const parsedIso = parseFlexibleDateToIso(trimmed);
    if (parsedIso) {
      setVisitDate(parsedIso);
      if (parsedIso < todayStr) {
        setDateInputError('Please choose today or an upcoming date.');
      } else if (parsedIso > maxDateStr) {
        setDateInputError(
          `Appointments can only be booked up to 1 month in advance (through ${maxDateDisplay}).`,
        );
      } else {
        const [y, m] = parsedIso.split('-').map(Number);
        setCalendarMonth({ year: y, month: m - 1 });
      }
    }
  };

  const handleDateTextBlur = () => {
    const trimmed = dateText.trim();
    if (!trimmed) {
      setDateInputError(null);
      return;
    }
    const parsedIso = parseFlexibleDateToIso(trimmed);
    if (parsedIso) {
      setVisitDate(parsedIso);
      setDateText(formatIsoToDisplay(parsedIso));
      if (parsedIso < todayStr) {
        setDateInputError('Please choose today or an upcoming date.');
      } else if (parsedIso > maxDateStr) {
        setDateInputError(
          `Appointments can only be booked up to 1 month in advance (through ${maxDateDisplay}).`,
        );
      } else {
        const [y, m] = parsedIso.split('-').map(Number);
        setCalendarMonth({ year: y, month: m - 1 });
        setDateInputError(null);
      }
    } else {
      setDateInputError('Enter a valid date (DD/MM/YYYY) or select from the calendar.');
    }
  };

  const handleSelectCalendarDate = (iso: string) => {
    if (iso < todayStr || iso > maxDateStr) return;
    setVisitDate(iso);
    setDateText(formatIsoToDisplay(iso));
    const [y, m] = iso.split('-').map(Number);
    setCalendarMonth({ year: y, month: m - 1 });
    setDateInputError(null);
    calendarButtonRef.current?.focus({ preventScroll: true });
    setCalendarOpen(false);
  };

  const handleToggleCalendar = () => {
    setReasonMenuOpen(false);
    setSessionMenuOpen(false);
    setCalendarOpen((prev) => {
      const next = !prev;
      if (next) {
        const candidate = parseFlexibleDateToIso(dateText) || visitDate || todayStr;
        const baseIso =
          candidate < todayStr ? todayStr : candidate > maxDateStr ? maxDateStr : candidate;
        const [y, m] = baseIso.split('-').map(Number);
        if (y && m) {
          setCalendarMonth({ year: y, month: m - 1 });
        }
      }
      return next;
    });
  };

  const firstDayOfMonth = new Date(calendarMonth.year, calendarMonth.month, 1).getDay();
  const daysInMonth = new Date(calendarMonth.year, calendarMonth.month + 1, 0).getDate();
  const calendarMonthLabel = new Date(
    calendarMonth.year,
    calendarMonth.month,
    1,
  ).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const [maxYear, maxMonth] = maxDateStr.split('-').map(Number);
  const canGoPrevMonth =
    calendarMonth.year > now.getFullYear() ||
    (calendarMonth.year === now.getFullYear() && calendarMonth.month > now.getMonth());
  const canGoNextMonth =
    calendarMonth.year < maxYear ||
    (calendarMonth.year === maxYear && calendarMonth.month < maxMonth - 1);

  const shiftCalendarMonth = (delta: number) => {
    setCalendarMonth((prev) => {
      const d = new Date(prev.year, prev.month + delta, 1);
      return { year: d.getFullYear(), month: d.getMonth() };
    });
  };

  const handlePhoneChange = (raw: string) => {
    const hasInvalidChars = /\D/.test(raw);
    const digitsOnly = raw.replace(/\D/g, '');
    const exceedsMax = digitsOnly.length > 10;
    const sanitized = digitsOnly.slice(0, 10);

    setPatientPhone(sanitized);

    if (hasInvalidChars) {
      setPhoneInputError('Enter numbers only (no letters or special characters).');
    } else if (exceedsMax) {
      setPhoneInputError('Mobile number cannot exceed 10 digits.');
    } else {
      setPhoneInputError(null);
    }
  };

  const handlePhoneBlur = () => {
    if (patientPhone.length > 0 && patientPhone.length < 10) {
      setPhoneInputError('Please enter a valid 10-digit mobile number.');
    } else {
      setPhoneInputError(null);
    }
  };

  const handleEmailChange = (raw: string) => {
    setPatientEmail(raw);
    if (raw.trim() === '') {
      setEmailInputError(null);
      return;
    }
    if (emailInputError) {
      const check = validateAndNormalizeOptionalEmail(raw);
      if (check.ok) {
        setEmailInputError(null);
      }
    }
  };

  const handleEmailBlur = () => {
    const trimmed = patientEmail.trim();
    setPatientEmail(trimmed);
    if (!trimmed) {
      setEmailInputError(null);
      return;
    }
    const check = validateAndNormalizeOptionalEmail(trimmed);
    setEmailInputError(check.ok ? null : check.error);
  };

  const handleAgeChange = (raw: string) => {
    const hasInvalidChars = /\D/.test(raw);
    const digitsOnly = raw.replace(/\D/g, '').slice(0, 3);
    setPatientAge(digitsOnly);

    if (hasInvalidChars) {
      setAgeInputError('Enter numbers only.');
    } else if (digitsOnly && (Number(digitsOnly) < 1 || Number(digitsOnly) > 120)) {
      setAgeInputError('Enter a valid age between 1 and 120.');
    } else {
      setAgeInputError(null);
    }
  };

  const handleAgeBlur = () => {
    if (!patientAge) {
      setAgeInputError(null);
      return;
    }
    const ageNum = Number(patientAge);
    if (!Number.isInteger(ageNum) || ageNum < 1 || ageNum > 120) {
      setAgeInputError('Enter a valid age between 1 and 120.');
    } else {
      setPatientAge(String(ageNum));
      setAgeInputError(null);
    }
  };

  const handleCopyPdfLink = () => {
    if (!whatsappResult?.pdfDownloadUrl || !navigator.clipboard) return;
    void navigator.clipboard.writeText(whatsappResult.pdfDownloadUrl).then(() => {
      setCopiedPdfLink(true);
      window.setTimeout(() => setCopiedPdfLink(false), 2500);
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setFormError(null);

    const trimmedName = patientName.trim();
    const ageDigits = patientAge.replace(/\D/g, '');
    const ageNum = Number(ageDigits);
    const trimmedGender = patientGender.trim();
    const digitsOnly = patientPhone.replace(/\D/g, '');
    const emailValidation = validateAndNormalizeOptionalEmail(patientEmail);
    const trimmedCity = patientCity.trim();
    const trimmedState = patientState.trim();
    const submitNow = new Date();

    if (trimmedName.length < 2) {
      setNameInputError('Please enter the patient full name.');
      setFormError('Please enter the patient full name.');
      focusInvalidField(localNameInputRef.current);
      return;
    }

    if (digitsOnly.length !== 10) {
      setPhoneInputError('Please enter a valid 10-digit mobile number.');
      setFormError('Please enter a valid 10-digit mobile number so our desk can confirm.');
      focusInvalidField(phoneInputRef.current);
      return;
    }

    if (!ageDigits || !Number.isInteger(ageNum) || ageNum < 1 || ageNum > 120) {
      setAgeInputError('Enter a valid age between 1 and 120.');
      setFormError('Please enter a valid patient age (1–120).');
      focusInvalidField(ageInputRef.current);
      return;
    }

    if (!trimmedGender) {
      setGenderInputError('Please select a gender.');
      setFormError('Please select the patient gender.');
      focusInvalidField(genderButtonRef.current);
      return;
    }

    if (!emailValidation.ok) {
      setEmailInputError(emailValidation.error);
      setFormError(emailValidation.error);
      focusInvalidField(emailInputRef.current);
      return;
    }

    if (trimmedCity.length < 2) {
      setCityInputError('Please enter the patient village, town, or city.');
      setFormError('Please enter the patient village, town, or city.');
      focusInvalidField(cityInputRef.current);
      return;
    }

    if (!trimmedState) {
      setStateInputError('Please select a state.');
      setFormError('Please select a state.');
      focusInvalidField(stateButtonRef.current);
      return;
    }

    const trimmedCustomReason = customReason.trim();
    if (visitReason === OTHER_VISIT_REASON && !isReasonLocked && trimmedCustomReason.length < 2) {
      setCustomReasonInputError('Please specify your reason for visit.');
      setFormError('Please specify your reason for visit.');
      focusInvalidField(customReasonInputRef.current);
      return;
    }

    const resolvedVisitReason =
      visitReason === OTHER_VISIT_REASON && !isReasonLocked
        ? `Others - ${trimmedCustomReason}`
        : visitReason;

    const resolvedVisitDate = parseFlexibleDateToIso(dateText);
    if (!resolvedVisitDate) {
      setDateInputError('Enter a valid date (DD/MM/YYYY) or select from the calendar.');
      setFormError(
        'Please enter a valid appointment date (DD/MM/YYYY) or select one from the calendar.',
      );
      focusInvalidField(dateInputRef.current);
      return;
    }

    const submitTodayIso = getLocalTodayIso(submitNow);
    const submitMaxIso = getMaxBookingDateIso(submitNow);

    if (resolvedVisitDate < submitTodayIso) {
      setDateInputError('Please choose today or an upcoming date.');
      setFormError('Please choose today or a future date for your appointment.');
      focusInvalidField(dateInputRef.current);
      return;
    }

    if (resolvedVisitDate > submitMaxIso) {
      const maxLabel = formatIsoToDisplay(submitMaxIso);
      setDateInputError(
        `Appointments can only be booked up to 1 month in advance (through ${maxLabel}).`,
      );
      setFormError(
        `Appointments can only be booked up to 1 month in advance (through ${maxLabel}).`,
      );
      focusInvalidField(dateInputRef.current);
      return;
    }

    const submitSunday = isDateSunday(resolvedVisitDate);
    const submitGroups = getSessionGroupsForDate(submitSunday);
    const chosenGroup =
      submitGroups.find((group) => group.id === selectedSessionId) || submitGroups[0];
    const submitNowMinutes = submitNow.getHours() * 60 + submitNow.getMinutes();

    const pickNextOpenSlot = (bookedMins: number[]) =>
      chosenGroup.slots.find(
        (slot) =>
          !bookedMins.some((mins) => mins >= slot.startMinutes && mins < slot.endMinutes) &&
          !(resolvedVisitDate === submitTodayIso && slot.startMinutes <= submitNowMinutes),
      );

    let chosenSlot = pickNextOpenSlot(bookedMinutesForDate);

    if (!chosenSlot) {
      const groupPassed =
        chosenGroup.slots.length > 0 &&
        chosenGroup.slots.every(
          (slot) => resolvedVisitDate === submitTodayIso && slot.startMinutes <= submitNowMinutes,
        );
      const errMsg = groupPassed
        ? 'Selected session has already passed today. Please choose an upcoming session or date.'
        : 'Selected session is currently full. Please choose another session or date.';
      setSessionInputError(errMsg);
      setFormError(errMsg);
      focusInvalidField(sessionButtonRef.current);
      return;
    }

    setNameInputError(null);
    setAgeInputError(null);
    setGenderInputError(null);
    setPhoneInputError(null);
    setEmailInputError(null);
    setCityInputError(null);
    setStateInputError(null);
    setCustomReasonInputError(null);
    setSessionInputError(null);
    setIsSubmitting(true);

    try {
      const basePayload = {
        patientName: trimmedName,
        patientAge: String(ageNum),
        patientGender: trimmedGender,
        patientPhone: digitsOnly,
        ...(emailValidation.value ? { patientEmail: emailValidation.value } : {}),
        patientCity: trimmedCity,
        patientState: trimmedState,
        visitReason: resolvedVisitReason,
        visitDate: resolvedVisitDate,
        notes: notes.trim(),
      };

      let result = await onSubmitBooking({
        ...basePayload,
        timeSlot: chosenSlot.rangeLabel,
      });

      if (!result.ok && result.code === 'SLOT_CONFLICT' && result.bookedSlotMinutes) {
        setServerBookedMinutes(result.bookedSlotMinutes);
        const fallbackSlot = pickNextOpenSlot(result.bookedSlotMinutes);
        if (fallbackSlot) {
          chosenSlot = fallbackSlot;
          result = await onSubmitBooking({
            ...basePayload,
            timeSlot: chosenSlot.rangeLabel,
          });
        }
      }

      if (!result.ok) {
        if (result.bookedSlotMinutes) {
          setServerBookedMinutes(result.bookedSlotMinutes);
        }
        if (result.code === 'SLOT_CONFLICT') {
          const fullMsg = 'Selected session is now full. Please choose another session or date.';
          setSessionInputError(fullMsg);
          setFormError(fullMsg);
          focusInvalidField(sessionButtonRef.current);
        } else {
          setFormError(result.error);
        }
        return;
      }

      setServerBookedMinutes(result.bookedSlotMinutes);
      if (!isModal) {
        setPatientName('');
        setPatientAge('');
        setPatientGender('');
        setPatientPhone('');
        setPatientEmail('');
        setEmailInputError(null);
        setPatientCity('');
        setPatientState('Andhra Pradesh');
        setCustomReason('');
        setNotes('');
      }
      setConfirmedBooking(result.booking);
      setClinicNotification(result.clinicNotification);
      setWhatsappResult(result.patientConfirmation);
      setCopiedPdfLink(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isModal && confirmedBooking) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch] p-gutter-md sm:p-gutter-xl flex flex-col items-center text-center gap-gutter-md">
        <div className="w-14 h-14 rounded-full bg-surface-variant text-primary flex items-center justify-center">
          <CheckCircle2 className="w-8 h-8" aria-hidden="true" />
        </div>
        <div className="flex flex-col gap-gutter-xs max-w-md">
          <h3 className="font-headline text-headline-md text-on-surface">
            Appointment confirmed
          </h3>
          <p className="font-body text-body-md text-on-surface-variant">
            Thank you,{' '}
            <strong className="text-on-surface font-medium">{confirmedBooking.patientName}</strong>.
            Your appointment is confirmed.{' '}
            {whatsappResult?.sent
              ? 'A WhatsApp confirmation was sent to '
              : 'WhatsApp confirmation could not be sent to '}
            <span className="font-mono text-on-surface tabular-nums">
              {confirmedBooking.patientPhone}
            </span>
            {whatsappResult?.sent
              ? '.'
              : '; your appointment is still confirmed. Your slip is available below.'}
          </p>
        </div>

        <div className="w-full rounded-xl border border-outline-variant bg-surface-container-low p-gutter-md text-left grid grid-cols-1 sm:grid-cols-2 gap-gutter-sm">
          <div className="flex flex-col gap-0.5">
            <span className="font-label text-label-sm uppercase tracking-wider text-on-surface-variant">
              Treatment / Reason
            </span>
            <span className="font-title text-title-md text-on-surface">
              {confirmedBooking.visitReason}
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="font-label text-label-sm uppercase tracking-wider text-on-surface-variant">
              Date &amp; Clinic-assigned appointment time
            </span>
            <span className="font-mono text-mono-md text-primary tabular-nums">
              {formatIsoToDisplay(confirmedBooking.visitDate)} · {confirmedBooking.timeSlot}
            </span>
          </div>
          {(confirmedBooking.patientAge || confirmedBooking.patientGender) && (
            <div className="flex flex-col gap-0.5 pt-gutter-xs border-t border-outline-variant/60">
              <span className="font-label text-label-sm uppercase tracking-wider text-on-surface-variant">
                Age &amp; Gender
              </span>
              <span className="font-body text-body-md text-on-surface">
                {[
                  confirmedBooking.patientAge ? `${confirmedBooking.patientAge} yrs` : '',
                  confirmedBooking.patientGender,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </div>
          )}
          {(confirmedBooking.patientCity || confirmedBooking.patientState) && (
            <div
              className={`flex flex-col gap-0.5 pt-gutter-xs border-t border-outline-variant/60 ${
                confirmedBooking.patientAge || confirmedBooking.patientGender ? '' : 'sm:col-span-2'
              }`}
            >
              <span className="font-label text-label-sm uppercase tracking-wider text-on-surface-variant">
                Village / Town / City &amp; State
              </span>
              <span className="font-body text-body-md text-on-surface">
                {[confirmedBooking.patientCity, confirmedBooking.patientState]
                  .filter(Boolean)
                  .join(', ')}
              </span>
            </div>
          )}
        </div>

        <div className="pt-gutter-xs flex flex-wrap items-center justify-center gap-gutter-sm w-full">
          <button
            type="button"
            onClick={() => downloadAppointmentPdf(confirmedBooking, whatsappResult?.slipPageUrl)}
            className="inline-flex items-center justify-center gap-gutter-xs min-h-11 px-gutter-lg py-2.5 rounded-full border border-primary bg-surface-variant text-primary-container hover:bg-primary hover:text-on-primary font-label text-label-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Download PDF</span>
          </button>
          {clinicNotification?.clinicWhatsappUrl && (
            <a
              href={clinicNotification.clinicWhatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={
                clinicNotification.sent
                  ? 'inline-flex items-center justify-center gap-gutter-xs max-w-full min-h-11 px-4 sm:px-gutter-lg py-2.5 rounded-full border border-outline bg-surface-container-lowest text-on-surface hover:border-primary hover:bg-surface-variant hover:text-primary-container font-label text-label-lg transition-colors text-center'
                  : 'inline-flex items-center justify-center gap-gutter-xs max-w-full min-h-11 px-4 sm:px-gutter-lg py-2.5 rounded-full bg-whatsapp hover:bg-whatsapp-hover text-on-whatsapp font-label text-label-lg transition-colors text-center'
              }
            >
              <MessageCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                {clinicNotification.sent
                  ? 'Message Clinic on WhatsApp'
                  : 'Send Booking to Clinic (WhatsApp)'}
              </span>
            </a>
          )}
          {whatsappResult?.pdfDownloadUrl && (
            <button
              type="button"
              onClick={handleCopyPdfLink}
              className="inline-flex items-center justify-center gap-gutter-xs min-h-11 px-gutter-md py-2.5 rounded-full border border-outline bg-surface-container-lowest text-on-surface-variant hover:border-primary hover:bg-surface-variant hover:text-primary-container font-label text-label-lg transition-colors cursor-pointer whitespace-nowrap"
            >
              {copiedPdfLink ? (
                <>
                  <Check className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                  <span>PDF Link Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Copy PDF Link</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={resetForm}
            className="min-h-11 px-gutter-lg py-2.5 rounded-full border border-outline bg-surface-container-lowest text-on-surface hover:border-primary hover:bg-surface-variant hover:text-primary-container font-label text-label-lg transition-colors cursor-pointer"
          >
            Book another
          </button>
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 px-gutter-xl py-2.5 rounded-full bg-primary text-on-primary hover:bg-primary-container font-label text-label-lg transition-colors cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    );
  }

  const dateDescribedBy = [
    dateInputError
      ? `${idPrefix}visit-date-error`
      : `${idPrefix}visit-date-hint`,
    isSundaySelected && !isBeyondBookingWindow ? `${idPrefix}visit-date-sunday` : null,
  ]
    .filter(Boolean)
    .join(' ');

  const twoColGrid = isModal
    ? 'grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-gutter-md'
    : 'grid grid-cols-1 md:grid-cols-2 gap-gutter-md md:gap-gutter-lg';

  const formFields = (
    <>
      {/* Patient Name & Mobile */}
      <div className={twoColGrid}>
        <div className="flex flex-col gap-gutter-xs">
          <label
            htmlFor={`${idPrefix}patient-name`}
            className="self-start font-label text-label-md text-on-surface"
          >
            Patient full name
          </label>
          <input
            id={`${idPrefix}patient-name`}
            ref={setNameInputEl}
            type="text"
            required
            value={patientName}
            onChange={(e) => {
              setPatientName(e.target.value);
              if (nameInputError && e.target.value.trim().length >= 2) {
                setNameInputError(null);
              }
            }}
            placeholder="e.g. Lakshmi Narayana"
            aria-invalid={nameInputError ? true : undefined}
            aria-describedby={
              nameInputError
                ? `${idPrefix}patient-name-error`
                : !isModal
                  ? `${idPrefix}patient-name-hint`
                  : undefined
            }
            className={`min-h-11 w-full rounded border bg-surface-container-lowest px-gutter-md py-2.5 font-body text-body-md text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:ring-1 ${
              nameInputError
                ? 'border-error focus:border-error focus:ring-error'
                : 'border-outline focus:border-primary focus:ring-primary'
            }`}
          />
          {nameInputError ? (
            <span
              id={`${idPrefix}patient-name-error`}
              aria-live="polite"
              className="font-body text-body-sm text-error"
            >
              {nameInputError}
            </span>
          ) : (
            !isModal && (
              <span
                id={`${idPrefix}patient-name-hint`}
                className="font-body text-body-sm text-on-surface-variant"
              >
                Name for the clinic register
              </span>
            )
          )}
        </div>

        <div className="flex flex-col gap-gutter-xs">
          <label
            htmlFor={`${idPrefix}patient-phone`}
            className="self-start font-label text-label-md text-on-surface"
          >
            Mobile number
          </label>
          <div className="relative flex items-center">
            <Phone
              className="w-4 h-4 absolute left-3 text-on-surface-variant pointer-events-none"
              aria-hidden="true"
            />
            <input
              id={`${idPrefix}patient-phone`}
              ref={phoneInputRef}
              type="tel"
              inputMode="numeric"
              pattern="[0-9]{10}"
              maxLength={10}
              autoComplete="tel-national"
              required
              value={patientPhone}
              onChange={(e) => handlePhoneChange(e.target.value)}
              onBlur={handlePhoneBlur}
              placeholder="9848012345"
              aria-invalid={phoneInputError ? true : undefined}
              aria-describedby={
                phoneInputError
                  ? `${idPrefix}patient-phone-error`
                  : !isModal
                    ? `${idPrefix}patient-phone-hint`
                    : undefined
              }
              className={`min-h-11 w-full rounded border bg-surface-container-lowest pl-10 pr-gutter-md py-2.5 font-mono text-mono-md text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:ring-1 ${
                phoneInputError
                  ? 'border-error focus:border-error focus:ring-error'
                  : 'border-outline focus:border-primary focus:ring-primary'
              }`}
            />
          </div>
          {phoneInputError ? (
            <span
              id={`${idPrefix}patient-phone-error`}
              aria-live="polite"
              className="font-body text-body-sm text-error"
            >
              {phoneInputError}
            </span>
          ) : (
            !isModal && (
              <span
                id={`${idPrefix}patient-phone-hint`}
                className="font-body text-body-sm text-on-surface-variant"
              >
                10-digit mobile number · we confirm your slot via call or SMS
              </span>
            )
          )}
        </div>
      </div>

      {/* Patient Email Address (Optional) */}
      <div className="flex flex-col gap-gutter-xs">
        <label
          htmlFor={`${idPrefix}patient-email`}
          className="self-start font-label text-label-md text-on-surface"
        >
          Email Address <span className="text-on-surface-variant font-normal">(Optional)</span>
        </label>
        <div className="relative flex items-center">
          <Mail
            className="w-4 h-4 absolute left-3 text-on-surface-variant pointer-events-none"
            aria-hidden="true"
          />
          <input
            id={`${idPrefix}patient-email`}
            ref={emailInputRef}
            type="email"
            inputMode="email"
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={MAX_PATIENT_EMAIL_LENGTH}
            value={patientEmail}
            onChange={(e) => handleEmailChange(e.target.value)}
            onBlur={handleEmailBlur}
            placeholder="Enter your email address"
            aria-invalid={emailInputError ? true : undefined}
            aria-describedby={
              emailInputError
                ? `${idPrefix}patient-email-error`
                : !isModal
                  ? `${idPrefix}patient-email-hint`
                  : undefined
            }
            className={`min-h-11 w-full rounded border bg-surface-container-lowest pl-10 pr-gutter-md py-2.5 font-body text-body-md text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:ring-1 ${
              emailInputError
                ? 'border-error focus:border-error focus:ring-error'
                : 'border-outline focus:border-primary focus:ring-primary'
            }`}
          />
        </div>
        {emailInputError ? (
          <span
            id={`${idPrefix}patient-email-error`}
            aria-live="polite"
            className="font-body text-body-sm text-error"
          >
            {emailInputError}
          </span>
        ) : (
          !isModal && (
            <span
              id={`${idPrefix}patient-email-hint`}
              className="font-body text-body-sm text-on-surface-variant"
            >
              Optional — leave blank if you prefer updates by phone or WhatsApp
            </span>
          )
        )}
      </div>

      {/* Patient Age & Gender */}
      <div
        className={
          isModal
            ? 'grid grid-cols-2 gap-3 sm:gap-gutter-md'
            : 'grid grid-cols-1 sm:grid-cols-2 gap-gutter-md md:gap-gutter-lg'
        }
      >
        <div className="flex flex-col gap-gutter-xs">
          <label
            htmlFor={`${idPrefix}patient-age`}
            className="self-start font-label text-label-md text-on-surface"
          >
            Age
          </label>
          <input
            id={`${idPrefix}patient-age`}
            ref={ageInputRef}
            type="text"
            inputMode="numeric"
            maxLength={3}
            required
            value={patientAge}
            onChange={(e) => handleAgeChange(e.target.value)}
            onBlur={handleAgeBlur}
            placeholder="e.g. 32"
            aria-invalid={ageInputError ? true : undefined}
            aria-describedby={
              ageInputError
                ? `${idPrefix}patient-age-error`
                : !isModal
                  ? `${idPrefix}patient-age-hint`
                  : undefined
            }
            className={`min-h-11 w-full rounded border bg-surface-container-lowest px-gutter-md py-2.5 font-mono text-mono-md text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:ring-1 ${
              ageInputError
                ? 'border-error focus:border-error focus:ring-error'
                : 'border-outline focus:border-primary focus:ring-primary'
            }`}
          />
          {ageInputError ? (
            <span
              id={`${idPrefix}patient-age-error`}
              aria-live="polite"
              className="font-body text-body-sm text-error"
            >
              {ageInputError}
            </span>
          ) : (
            !isModal && (
              <span
                id={`${idPrefix}patient-age-hint`}
                className="font-body text-body-sm text-on-surface-variant"
              >
                Patient age in years
              </span>
            )
          )}
        </div>

        <div className="flex flex-col gap-gutter-xs">
          <label
            htmlFor={`${idPrefix}patient-gender`}
            className="self-start font-label text-label-md text-on-surface"
          >
            Gender
          </label>
          <UpwardSelect
            id={`${idPrefix}patient-gender`}
            buttonRef={genderButtonRef}
            listboxAriaLabel="Select gender"
            placeholder="Select gender"
            invalid={Boolean(genderInputError)}
            ariaDescribedBy={genderInputError ? `${idPrefix}patient-gender-error` : undefined}
            value={patientGender}
            options={PATIENT_GENDERS}
            onChange={(nextGender) => {
              setPatientGender(nextGender);
              setGenderInputError(null);
            }}
            onDismissOutside={onSubmenuDismissed}
          />
          {genderInputError && (
            <span
              id={`${idPrefix}patient-gender-error`}
              aria-live="polite"
              className="font-body text-body-sm text-error"
            >
              {genderInputError}
            </span>
          )}
        </div>
      </div>

      {/* Patient Village / Town / City & State */}
      <div className={twoColGrid}>
        <div className="flex flex-col gap-gutter-xs">
          <label
            htmlFor={`${idPrefix}patient-city`}
            className="self-start font-label text-label-md text-on-surface"
          >
            Village / Town / City
          </label>
          <div className="relative flex items-center">
            <MapPin
              className="w-4 h-4 absolute left-3 text-on-surface-variant pointer-events-none"
              aria-hidden="true"
            />
            <input
              id={`${idPrefix}patient-city`}
              ref={cityInputRef}
              type="text"
              required
              value={patientCity}
              onChange={(e) => {
                setPatientCity(e.target.value);
                if (cityInputError && e.target.value.trim().length >= 2) {
                  setCityInputError(null);
                }
              }}
              placeholder="e.g. Chilakaluripet"
              aria-invalid={cityInputError ? true : undefined}
              aria-describedby={cityInputError ? `${idPrefix}patient-city-error` : undefined}
              className={`min-h-11 w-full rounded border bg-surface-container-lowest pl-10 pr-gutter-md py-2.5 font-body text-body-md text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:ring-1 ${
                cityInputError
                  ? 'border-error focus:border-error focus:ring-error'
                  : 'border-outline focus:border-primary focus:ring-primary'
              }`}
            />
          </div>
          {cityInputError && (
            <span
              id={`${idPrefix}patient-city-error`}
              aria-live="polite"
              className="font-body text-body-sm text-error"
            >
              {cityInputError}
            </span>
          )}
        </div>

        <div className="flex flex-col gap-gutter-xs">
          <label
            htmlFor={`${idPrefix}patient-state`}
            className="self-start font-label text-label-md text-on-surface"
          >
            State
          </label>
          <UpwardSelect
            id={`${idPrefix}patient-state`}
            buttonRef={stateButtonRef}
            listboxAriaLabel="Select state"
            searchable
            searchPlaceholder="Type to filter state..."
            invalid={Boolean(stateInputError)}
            ariaDescribedBy={stateInputError ? `${idPrefix}patient-state-error` : undefined}
            value={patientState}
            options={INDIAN_STATES}
            onChange={(nextState) => {
              setPatientState(nextState);
              setStateInputError(null);
            }}
            onDismissOutside={onSubmenuDismissed}
          />
          {stateInputError && (
            <span
              id={`${idPrefix}patient-state-error`}
              aria-live="polite"
              className="font-body text-body-sm text-error"
            >
              {stateInputError}
            </span>
          )}
        </div>
      </div>

      {/* Reason for Visit & Preferred Date */}
      <div
        className={
          isModal
            ? 'grid grid-cols-1 sm:grid-cols-2 gap-gutter-md items-start'
            : 'grid grid-cols-1 md:grid-cols-2 gap-gutter-md md:gap-gutter-lg items-start'
        }
      >
        <div className="flex flex-col gap-gutter-xs">
          <label
            ref={reasonLabelRef}
            htmlFor={`${idPrefix}visit-reason`}
            className="self-start font-label text-label-md text-on-surface"
          >
            Reason for visit
          </label>
          <div ref={reasonFieldRef} className="relative">
            <button
              id={`${idPrefix}visit-reason`}
              ref={reasonButtonRef}
              type="button"
              disabled={isReasonLocked}
              aria-haspopup="listbox"
              aria-expanded={!isReasonLocked && reasonMenuOpen}
              aria-controls={reasonPopoverId}
              aria-activedescendant={activeReasonOptionId}
              aria-describedby={isReasonLocked ? `${idPrefix}visit-reason-hint` : undefined}
              onClick={() => {
                if (isReasonLocked) return;
                setCalendarOpen(false);
                setSessionMenuOpen(false);
                setReasonMenuOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    const selectedIdx = filteredReasons.indexOf(visitReason);
                    setActiveReasonIndex(selectedIdx >= 0 ? selectedIdx : filteredReasons.length > 0 ? 0 : -1);
                  }
                  return next;
                });
              }}
              onKeyDown={handleReasonNavigationKeyDown}
              className={`ios-picker-trigger min-h-11 w-full rounded-2xl border px-gutter-md py-3 font-body text-body-md text-on-surface flex items-center justify-between gap-gutter-sm text-left transition-colors duration-150 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary ${
                isReasonLocked
                  ? 'border-outline-variant bg-surface-container-low cursor-default disabled:opacity-100'
                  : reasonMenuOpen
                    ? 'border-primary ring-1 ring-primary bg-surface-container-lowest cursor-pointer'
                    : 'border-outline bg-surface-container-lowest cursor-pointer'
              }`}
            >
              <span className="truncate">{visitReason}</span>
              {isReasonLocked ? (
                <Lock className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown
                  className={`w-4 h-4 text-on-surface-variant shrink-0 transition-transform duration-150 ease-out ${
                    reasonMenuOpen ? 'rotate-180 text-primary' : ''
                  }`}
                  aria-hidden="true"
                />
              )}
            </button>

            <UpwardPopover
              open={!isReasonLocked && reasonMenuOpen}
              anchorRef={reasonFieldRef}
              id={reasonPopoverId}
              role="listbox"
              ariaLabel="Select reason for visit"
              maxHeight={290}
            >
              <DropdownSearchBar
                open={reasonMenuOpen}
                value={reasonSearch}
                onChange={(nextSearch) => {
                  setReasonSearch(nextSearch);
                  const nextFiltered = filterReasonsList(nextSearch);
                  setActiveReasonIndex(nextFiltered.length > 0 ? 0 : -1);
                }}
                placeholder="Type to filter reason..."
                ariaControls={reasonPopoverId}
                ariaExpanded={!isReasonLocked && reasonMenuOpen}
                ariaActiveDescendant={activeReasonOptionId}
                onKeyDown={handleReasonNavigationKeyDown}
                onEnter={() => {
                  if (filteredReasons.length === 0) return;
                  const targetIdx =
                    activeReasonIndex >= 0 && activeReasonIndex < filteredReasons.length
                      ? activeReasonIndex
                      : 0;
                  selectReasonOption(filteredReasons[targetIdx]);
                }}
              />
              <div
                ref={reasonListRef}
                className="flex-1 min-h-0 overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch] [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-outline-variant hover:[&::-webkit-scrollbar-thumb]:bg-outline p-1.5 flex flex-col gap-0.5"
              >
                {filteredReasons.length === 0 ? (
                  <div className="px-3.5 py-3 text-center font-body text-body-sm text-on-surface-variant">
                    No matching reasons
                  </div>
                ) : (
                  filteredReasons.map((reason, idx) => {
                    const isSelected = visitReason === reason;
                    const isHighlighted = idx === activeReasonIndex;
                    return (
                      <button
                        key={reason}
                        id={`${reasonPopoverId}-opt-${idx}`}
                        ref={(el) => {
                          reasonOptionRefs.current[idx] = el;
                          if (isSelected) selectedReasonOptionRef.current = el;
                        }}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onMouseEnter={() => setActiveReasonIndex(idx)}
                        onClick={() => selectReasonOption(reason)}
                        className={`ios-picker-option min-h-11 w-full rounded-xl px-3.5 py-2.5 text-left font-body text-body-md flex items-center justify-between gap-gutter-sm transition-colors duration-150 cursor-pointer ${
                          isSelected
                            ? `bg-surface-variant text-primary-container font-medium ${
                                isHighlighted ? 'ring-1 ring-primary/60' : ''
                              }`
                            : isHighlighted
                              ? 'bg-surface-variant/75 text-on-surface ring-1 ring-primary/45'
                              : 'text-on-surface hover:bg-surface-variant/70'
                        }`}
                      >
                        <span className="leading-snug">{reason}</span>
                        {isSelected && (
                          <Check
                            className="w-4 h-4 text-primary-container shrink-0"
                            strokeWidth={2.5}
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </UpwardPopover>
          </div>

          {visitReason === OTHER_VISIT_REASON && !isReasonLocked && (
            <>
              <input
                id={`${idPrefix}visit-reason-other`}
                ref={customReasonInputRef}
                type="text"
                required
                value={customReason}
                onChange={(e) => {
                  setCustomReason(e.target.value);
                  if (customReasonInputError && e.target.value.trim().length >= 2) {
                    setCustomReasonInputError(null);
                  }
                }}
                placeholder="Please specify your reason for visit"
                aria-label="Specify your reason for visit"
                aria-invalid={customReasonInputError ? true : undefined}
                aria-describedby={
                  customReasonInputError ? `${idPrefix}visit-reason-other-error` : undefined
                }
                className={`min-h-11 mt-1 w-full rounded border bg-surface-container-lowest px-gutter-md py-2 font-body text-body-md text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:ring-1 ${
                  customReasonInputError
                    ? 'border-error focus:border-error focus:ring-error'
                    : 'border-outline focus:border-primary focus:ring-primary'
                }`}
              />
              {customReasonInputError && (
                <span
                  id={`${idPrefix}visit-reason-other-error`}
                  aria-live="polite"
                  className="font-body text-body-sm text-error"
                >
                  {customReasonInputError}
                </span>
              )}
            </>
          )}

          {isReasonLocked && (
            <div
              id={`${idPrefix}visit-reason-hint`}
              className="flex items-center justify-between gap-gutter-sm font-body text-body-sm text-on-surface-variant"
            >
              <span className="inline-flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-primary shrink-0" aria-hidden="true" />
                <span>Locked to selected treatment</span>
              </span>
              <button
                type="button"
                onClick={() => setIsReasonLocked(false)}
                className="min-h-11 px-3 inline-flex items-center justify-center rounded-lg font-label text-label-md text-primary hover:underline cursor-pointer shrink-0"
              >
                Change
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-gutter-xs">
          <label
            htmlFor={`${idPrefix}visit-date`}
            className="self-start font-label text-label-md text-on-surface"
          >
            Preferred date
          </label>
          <div ref={dateFieldRef} className="relative">
            <div className="relative flex items-center">
              <input
                id={`${idPrefix}visit-date`}
                ref={dateInputRef}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                required
                value={dateText}
                onChange={(e) => handleDateTextChange(e.target.value)}
                onBlur={handleDateTextBlur}
                placeholder="DD/MM/YYYY"
                aria-invalid={dateInputError ? true : undefined}
                aria-describedby={dateDescribedBy}
                className={`min-h-11 w-full rounded border bg-surface-container-lowest pl-gutter-md pr-11 py-2.5 font-mono text-mono-md text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:ring-1 ${
                  dateInputError
                    ? 'border-error focus:border-error focus:ring-error'
                    : 'border-outline focus:border-primary focus:ring-primary'
                }`}
              />
              <button
                ref={calendarButtonRef}
                type="button"
                onClick={handleToggleCalendar}
                aria-label={calendarOpen ? 'Close calendar' : 'Open calendar'}
                aria-expanded={calendarOpen}
                aria-haspopup="dialog"
                className="absolute right-0.5 inline-flex items-center justify-center w-11 h-11 rounded text-primary hover:bg-surface-variant transition-colors cursor-pointer"
              >
                <Calendar className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <UpwardPopover
              open={calendarOpen}
              anchorRef={dateFieldRef}
              id={calendarPopoverId}
              role="dialog"
              ariaLabel="Choose appointment date"
              alignRight
              minWidth={364}
              maxHeight={480}
            >
              <div className="px-0.5 py-1.5 sm:p-gutter-sm flex flex-col gap-1.5 sm:gap-gutter-xs overflow-y-auto">
                <div className="flex items-center justify-between gap-gutter-xs">
                  <button
                    type="button"
                    disabled={!canGoPrevMonth}
                    onClick={() => shiftCalendarMonth(-1)}
                    aria-label="Previous month"
                    className="inline-flex items-center justify-center w-11 h-11 rounded-full border border-outline text-on-surface hover:border-primary hover:text-primary disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                  </button>
                  <span className="font-title text-title-md text-on-surface">
                    {calendarMonthLabel}
                  </span>
                  <button
                    type="button"
                    disabled={!canGoNextMonth}
                    onClick={() => shiftCalendarMonth(1)}
                    aria-label="Next month"
                    className="inline-flex items-center justify-center w-11 h-11 rounded-full border border-outline text-on-surface hover:border-primary hover:text-primary disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <ChevronRight className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>

                <div className="grid grid-cols-7 gap-0.5 sm:gap-1 text-center">
                  {WEEKDAY_LABELS.map((dayName) => (
                    <span
                      key={dayName}
                      className="font-label text-label-sm text-on-surface-variant py-0.5"
                    >
                      {dayName}
                    </span>
                  ))}
                  {Array.from({ length: firstDayOfMonth }).map((_, idx) => (
                    <span key={`empty-${idx}`} aria-hidden="true" />
                  ))}
                  {Array.from({ length: daysInMonth }, (_, idx) => {
                    const dayNum = idx + 1;
                    const iso = `${String(calendarMonth.year).padStart(4, '0')}-${String(
                      calendarMonth.month + 1,
                    ).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
                    const isOutOfRange = iso < todayStr || iso > maxDateStr;
                    const isSelected = iso === visitDate && !isOutOfRange;
                    const isToday = iso === todayStr;
                    return (
                      <button
                        key={iso}
                        type="button"
                        disabled={isOutOfRange}
                        aria-pressed={isSelected}
                        onClick={() => handleSelectCalendarDate(iso)}
                        className={`min-h-11 w-full rounded-lg font-mono text-body-sm tabular-nums transition-colors ${
                          isOutOfRange
                            ? 'text-outline opacity-40 cursor-not-allowed'
                            : isSelected
                              ? 'bg-primary text-on-primary font-semibold cursor-pointer'
                              : isToday
                                ? 'border border-primary text-primary-container font-semibold hover:bg-surface-variant hover:text-primary-container cursor-pointer'
                                : 'text-on-surface hover:bg-surface-variant cursor-pointer'
                        }`}
                      >
                        {dayNum}
                      </button>
                    );
                  })}
                </div>

                <div className="pt-gutter-xs border-t border-outline-variant flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => handleSelectCalendarDate(todayStr)}
                    className="min-h-11 px-3 inline-flex items-center justify-center rounded-lg font-label text-label-md text-primary hover:underline cursor-pointer"
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      calendarButtonRef.current?.focus({ preventScroll: true });
                      setCalendarOpen(false);
                    }}
                    className="min-h-11 px-3 inline-flex items-center justify-center rounded-lg font-label text-label-md text-on-surface-variant hover:text-on-surface cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              </div>
            </UpwardPopover>
          </div>

          {dateInputError ? (
            <span
              id={`${idPrefix}visit-date-error`}
              aria-live="polite"
              className="font-body text-body-sm text-error"
            >
              {dateInputError}
            </span>
          ) : (
            <span
              id={`${idPrefix}visit-date-hint`}
              className="font-body text-body-sm text-on-surface-variant"
            >
              Type DD/MM/YYYY or tap calendar · up to {maxDateDisplay}
            </span>
          )}

          {isSundaySelected && !isBeyondBookingWindow && (
            <span
              id={`${idPrefix}visit-date-sunday`}
              className="font-body text-body-sm text-tertiary"
            >
              Sunday hours: 10:30 AM – 3:00 PM (1:00 PM – 2:00 PM lunch break).
            </span>
          )}
        </div>
      </div>

      {/* Session Dropdown */}
      <div className="flex flex-col gap-gutter-xs">
        <label
          htmlFor={`${idPrefix}visit-session`}
          className="self-start font-label text-label-md text-on-surface"
        >
          Session
        </label>
        <div ref={sessionFieldRef} className="relative">
          <button
            id={`${idPrefix}visit-session`}
            ref={sessionButtonRef}
            type="button"
            disabled={isInvalidDateWindow}
            aria-haspopup="listbox"
            aria-expanded={sessionMenuOpen}
            aria-controls={sessionPopoverId}
            aria-activedescendant={activeSessionOptionId}
            aria-invalid={timeValidationError ? true : undefined}
            aria-describedby={
              timeValidationError ? `${idPrefix}visit-session-error` : `${idPrefix}visit-session-hint`
            }
            onClick={() => {
              if (isInvalidDateWindow) return;
              setCalendarOpen(false);
              setReasonMenuOpen(false);
              setSessionMenuOpen((prev) => {
                const next = !prev;
                if (next) {
                  const selectedIdx = filteredSessionEntries.findIndex(
                    (entry) => entry.key === activeSessionGroup.id && !entry.disabled,
                  );
                  setActiveSessionIndex(
                    selectedIdx >= 0
                      ? selectedIdx
                      : findNextEnabledOptionIndex(filteredSessionEntries, 0, 1),
                  );
                }
                return next;
              });
            }}
            onKeyDown={handleSessionNavigationKeyDown}
            className={`ios-picker-trigger min-h-11 w-full rounded-2xl border bg-surface-container-lowest px-gutter-md py-3 font-body text-body-md text-on-surface flex items-center justify-between gap-gutter-sm text-left transition-colors duration-150 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:ring-1 disabled:opacity-50 disabled:cursor-not-allowed ${
              timeValidationError
                ? 'border-error focus:border-error focus:ring-error cursor-pointer'
                : sessionMenuOpen
                  ? 'border-primary ring-1 ring-primary cursor-pointer'
                  : 'border-outline focus:border-primary focus:ring-primary cursor-pointer'
            }`}
          >
            <span className="min-w-0 flex-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-left">
              <span className="font-medium leading-tight">{activeSessionGroup.title}</span>
              <span className="font-mono text-label-sm text-on-surface-variant tabular-nums whitespace-nowrap shrink-0">
                {activeSessionGroup.hoursLabel}
              </span>
              {activeSessionPassed && (
                <span className="font-label text-label-sm text-muted shrink-0">Passed</span>
              )}
            </span>
            <ChevronDown
              className={`w-4 h-4 text-on-surface-variant shrink-0 transition-transform duration-150 ease-out ${
                sessionMenuOpen ? 'rotate-180 text-primary' : ''
              }`}
              aria-hidden="true"
            />
          </button>

          <UpwardPopover
            open={sessionMenuOpen}
            anchorRef={sessionFieldRef}
            id={sessionPopoverId}
            role="listbox"
            ariaLabel="Select appointment session"
            maxHeight={340}
          >
            <DropdownSearchBar
              open={sessionMenuOpen}
              value={sessionSearch}
              onChange={(nextSearch) => {
                setSessionSearch(nextSearch);
                const nextFiltered = filterSessionEntries(nextSearch);
                setActiveSessionIndex(findNextEnabledOptionIndex(nextFiltered, 0, 1));
              }}
              placeholder="Type to filter session..."
              ariaControls={sessionPopoverId}
              ariaExpanded={sessionMenuOpen}
              ariaActiveDescendant={activeSessionOptionId}
              onKeyDown={handleSessionNavigationKeyDown}
              onEnter={() => {
                const targetIndex =
                  activeSessionIndex >= 0 &&
                  activeSessionIndex < filteredSessionEntries.length &&
                  !filteredSessionEntries[activeSessionIndex]?.disabled
                    ? activeSessionIndex
                    : findNextEnabledOptionIndex(filteredSessionEntries, 0, 1);
                if (targetIndex < 0) return;
                const entry = filteredSessionEntries[targetIndex];
                selectSessionEntry(entry.key, entry.disabled);
              }}
            />
            <div className="flex-1 min-h-0 p-1.5 flex flex-col gap-0.5 overflow-y-auto">
              {filteredSessionEntries.length === 0 ? (
                <div className="px-3.5 py-3 text-center font-body text-body-sm text-on-surface-variant">
                  No matching sessions
                </div>
              ) : (
                filteredSessionEntries.map((entry, idx) => {
                  const { key: sessionKey, group, disabled: isSundayClosedEvening, openCount, allPassed, labelTitle } =
                    entry;
                  const isSelected = activeSessionGroup.id === sessionKey;
                  const isHighlighted = idx === activeSessionIndex && !isSundayClosedEvening;

                  return (
                    <div key={sessionKey} className="flex flex-col gap-0.5">
                      <button
                        id={`${sessionPopoverId}-opt-${idx}`}
                        ref={(el) => {
                          sessionOptionRefs.current[idx] = el;
                        }}
                        type="button"
                        role="option"
                        disabled={isSundayClosedEvening}
                        aria-disabled={isSundayClosedEvening || undefined}
                        aria-selected={isSelected}
                        onMouseEnter={() => {
                          if (!isSundayClosedEvening) setActiveSessionIndex(idx);
                        }}
                        onClick={() => selectSessionEntry(sessionKey, isSundayClosedEvening)}
                        className={`ios-picker-option min-h-11 w-full rounded-xl px-3.5 py-2.5 text-left flex items-center justify-between gap-gutter-sm transition-colors duration-150 ${
                          isSundayClosedEvening
                            ? 'text-outline opacity-60 cursor-not-allowed'
                            : isSelected
                              ? `bg-surface-variant text-primary-container font-medium cursor-pointer ${
                                  isHighlighted ? 'ring-1 ring-primary/60' : ''
                                }`
                              : isHighlighted
                                ? 'bg-surface-variant/75 text-on-surface ring-1 ring-primary/45 cursor-pointer'
                                : allPassed
                                  ? 'text-on-surface-variant hover:bg-surface-variant/50 cursor-pointer'
                                  : 'text-on-surface hover:bg-surface-variant/70 cursor-pointer'
                        }`}
                      >
                        <span className="flex flex-col gap-0.5 min-w-0">
                          <span className="font-body text-body-md leading-snug">{labelTitle}</span>
                          <span className="font-mono text-label-sm text-on-surface-variant tabular-nums">
                            {group ? group.hoursLabel : 'Closed on Sundays'}
                          </span>
                        </span>
                        <span className="inline-flex items-center gap-1.5 shrink-0">
                          {group && (
                            <span
                              className={`font-label text-label-sm tabular-nums ${
                                openCount > 0
                                  ? 'text-primary-container'
                                  : allPassed
                                    ? 'text-on-surface-variant'
                                    : 'text-error'
                              }`}
                            >
                              {openCount > 0 ? 'Available' : allPassed ? 'Passed' : 'Full'}
                            </span>
                          )}
                          {isSelected && (
                            <Check
                              className="w-4 h-4 text-primary-container shrink-0"
                              strokeWidth={2.5}
                              aria-hidden="true"
                            />
                          )}
                        </span>
                      </button>

                      {!sessionSearch.trim() && sessionKey === 'morning' && (
                        <div className="mx-1.5 my-0.5 rounded-lg border border-dashed border-secondary/40 bg-secondary-container/60 px-2.5 py-1.5 flex items-center justify-between gap-2 text-on-secondary-container">
                          <span className="inline-flex items-center gap-1.5 font-label text-label-sm">
                            <Coffee className="w-3.5 h-3.5 text-secondary shrink-0" aria-hidden="true" />
                            <span>Lunch Break</span>
                          </span>
                          <span className="font-mono text-label-sm tabular-nums">
                            1:00 PM – 2:00 PM
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </UpwardPopover>
        </div>

        {timeValidationError ? (
          <span
            id={`${idPrefix}visit-session-error`}
            aria-live="polite"
            className="font-body text-body-sm text-error"
          >
            {timeValidationError}
          </span>
        ) : (
          <div
            id={`${idPrefix}visit-session-hint`}
            className="font-body text-body-sm text-on-surface-variant flex flex-col gap-0.5"
          >
            {proposedAssignedSlot ? (
              <span>
                Proposed clinic-assigned appointment time:{' '}
                <strong className="font-mono font-semibold text-primary tabular-nums">
                  {proposedAssignedSlot.rangeLabel}
                </strong>{' '}
                (the clinic assigns the next available 30-minute slot within {activeSessionGroup.title}).
              </span>
            ) : (
              <span>
                {`No open 30-minute appointments remain in ${activeSessionGroup.title} on ${formatIsoToDisplay(visitDate)}. Choose another session or date; the clinic assigns the next available 30-minute slot within the selected session.`}
              </span>
            )}
            <span className="text-muted">
              {`Session hours: ${activeSessionGroup.hoursLabel} · Afternoon lunch break: 1:00 PM – 2:00 PM`}
            </span>
          </div>
        )}
      </div>

      {/* Notes */}
      <div className="flex flex-col gap-gutter-xs">
        <label
          htmlFor={`${idPrefix}visit-notes`}
          className="self-start font-label text-label-md text-on-surface"
        >
          Symptoms or notes (optional)
        </label>
        <textarea
          id={`${idPrefix}visit-notes`}
          rows={isModal ? 2 : 3}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Share any tooth pain, sensitivity, or preferred language (Telugu / English / Hindi)"
          className={`min-h-11 w-full rounded border border-outline bg-surface-container-lowest px-gutter-md ${
            isModal ? 'py-2' : 'py-2.5'
          } font-body text-body-md text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:ring-1 focus:ring-primary`}
        />
      </div>

      {formError && (
        <div
          role="alert"
          className={`bg-error-container border border-error rounded-lg ${
            isModal ? 'p-gutter-sm' : 'p-gutter-md'
          } flex items-start gap-gutter-sm text-on-error-container`}
        >
          <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="font-body text-body-sm">{formError}</span>
        </div>
      )}
    </>
  );

  if (isModal) {
    return (
      <form onSubmit={handleSubmit} noValidate className="flex flex-col flex-1 min-h-0">
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch] px-3.5 py-3 sm:px-6 sm:py-4 flex flex-col gap-3 sm:gap-3.5">
          {formFields}
        </div>

        <div className="shrink-0 px-3.5 sm:px-6 py-2.5 sm:py-3 border-t border-outline-variant bg-surface-container-lowest flex items-center justify-end gap-2.5 sm:gap-gutter-sm">
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 min-h-11 px-4 sm:px-gutter-lg py-2.5 rounded-full border border-outline bg-surface-container-lowest text-on-surface hover:border-primary hover:bg-surface-variant hover:text-primary-container font-label text-label-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSubmitting}
            className="flex-1 sm:flex-none inline-flex items-center justify-center gap-gutter-xs sm:gap-gutter-sm min-h-11 px-4 sm:px-gutter-lg py-2.5 rounded-full bg-primary text-on-primary hover:bg-primary-container font-label text-label-lg transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <Calendar className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{isSubmitting ? 'Booking slot…' : 'Submit appointment'}</span>
          </button>
        </div>
      </form>
    );
  }

  return (
    <>
      <form
        onSubmit={handleSubmit}
        noValidate
        className="flex flex-col gap-gutter-md md:gap-gutter-lg"
      >
        {formFields}

        <div className="pt-gutter-xs sm:pt-gutter-sm flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center justify-between gap-gutter-sm sm:gap-gutter-md">
          <span className="order-2 sm:order-1 font-body text-body-sm text-on-surface-variant text-center sm:text-left">
            Walk-ins are also welcome during clinic hours.
          </span>
          <button
            type="submit"
            disabled={isSubmitting}
            className="order-1 sm:order-2 inline-flex items-center justify-center gap-gutter-sm min-h-11 px-gutter-lg py-3 rounded-full bg-primary text-on-primary hover:bg-primary-container focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring transition-colors duration-state-change cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <Calendar className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="font-label text-label-lg">
              {isSubmitting ? 'Booking slot…' : 'Confirm appointment request'}
            </span>
          </button>
        </div>
      </form>

      {confirmedBooking && (
        <div
          role="status"
          className="mt-gutter-md md:mt-gutter-lg bg-surface-variant border border-primary rounded-lg p-gutter-md md:p-gutter-lg flex items-start gap-gutter-sm md:gap-gutter-md"
        >
          <CheckCircle2 className="w-6 h-6 text-primary shrink-0 mt-0.5" aria-hidden="true" />
          <div className="flex flex-col gap-gutter-sm flex-1 min-w-0">
            <div className="flex flex-col gap-gutter-xs">
              <h2 className="font-title text-title-lg text-on-surface">
                Appointment request received
              </h2>
              <p className="font-body text-body-md text-on-surface-variant">
                {confirmedBooking.patientName}
                {(confirmedBooking.patientAge ||
                  confirmedBooking.patientGender ||
                  confirmedBooking.patientCity ||
                  confirmedBooking.patientState) && (
                  <>
                    {' '}
                    (
                    {[
                      confirmedBooking.patientAge ? `${confirmedBooking.patientAge} yrs` : '',
                      confirmedBooking.patientGender,
                      [confirmedBooking.patientCity, confirmedBooking.patientState]
                        .filter(Boolean)
                        .join(', '),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    )
                  </>
                )}
                , your appointment is confirmed for{' '}
                <span className="font-mono tabular-nums text-on-surface">
                  {formatIsoToDisplay(confirmedBooking.visitDate)}
                </span>{' '}
                at{' '}
                <span className="font-mono tabular-nums text-on-surface">
                  {confirmedBooking.timeSlot}
                </span>.{' '}
                {whatsappResult?.sent
                  ? 'A WhatsApp confirmation was sent to '
                  : 'WhatsApp confirmation could not be sent to '}
                <span className="font-mono tabular-nums text-on-surface">
                  {confirmedBooking.patientPhone}
                </span>
                {whatsappResult?.sent
                  ? '.'
                  : '; your appointment is still confirmed. Download your slip below.'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-gutter-sm">
              <button
                type="button"
                onClick={() => downloadAppointmentPdf(confirmedBooking, whatsappResult?.slipPageUrl)}
                className="inline-flex items-center justify-center gap-gutter-xs min-h-11 px-gutter-lg py-2 rounded-full border border-primary bg-surface-container-lowest text-primary hover:bg-primary hover:text-on-primary font-label text-label-md transition-colors cursor-pointer whitespace-nowrap"
              >
                <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Download PDF</span>
              </button>

              {clinicNotification?.clinicWhatsappUrl && (
                <a
                  href={clinicNotification.clinicWhatsappUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={
                    clinicNotification.sent
                      ? 'inline-flex items-center justify-center gap-gutter-xs max-w-full min-h-11 px-4 sm:px-gutter-lg py-2.5 rounded-full border border-outline bg-surface-container-lowest text-on-surface hover:border-primary hover:bg-surface-variant hover:text-primary-container font-label text-label-md transition-colors text-center'
                      : 'inline-flex items-center justify-center gap-gutter-xs max-w-full min-h-11 px-4 sm:px-gutter-lg py-2.5 rounded-full bg-whatsapp hover:bg-whatsapp-hover text-on-whatsapp font-label text-label-md transition-colors text-center'
                  }
                >
                  <MessageCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>
                    {clinicNotification.sent
                      ? 'Message Clinic on WhatsApp'
                      : 'Send Booking to Clinic (WhatsApp)'}
                  </span>
                </a>
              )}

              {whatsappResult?.pdfDownloadUrl && (
                <button
                  type="button"
                  onClick={handleCopyPdfLink}
                  className="inline-flex items-center justify-center gap-gutter-xs min-h-11 px-gutter-md py-2 rounded-full border border-outline bg-surface-container-lowest text-on-surface-variant hover:border-primary hover:bg-surface-variant hover:text-primary-container font-label text-label-md transition-colors cursor-pointer whitespace-nowrap"
                >
                  {copiedPdfLink ? (
                    <>
                      <Check className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                      <span>PDF Link Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span>Copy PDF Link</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
