export interface FaqItem {
  id: string;
  category: 'appointments' | 'care' | 'privacy';
  question: string;
  answer: string;
}

export interface PolicySection {
  id: string;
  title: string;
  paragraphs: string[];
  bullets?: string[];
}

export const FAQ_ITEMS: FaqItem[] = [
  {
    id: 'faq-book-online',
    category: 'appointments',
    question: 'How do I book an appointment at Krishna Dental Clinic?',
    answer:
      'You can schedule a 30-minute consultation slot directly on the Book an Appointment page by selecting your preferred date, time slot, and treatment reason, or by calling 099486 04141 / 93939 88929 during clinic hours.',
  },
  {
    id: 'faq-advance-payment',
    category: 'appointments',
    question: 'Is any online advance payment required to reserve a slot?',
    answer:
      'No online advance payment is required. You can reserve your consultation time online and settle applicable clinical charges directly at the clinic after your examination.',
  },
  {
    id: 'faq-arrival',
    category: 'appointments',
    question: 'How early should I arrive before my appointment?',
    answer:
      'Please plan to arrive 10 minutes before your scheduled slot so our reception team can confirm your registration details and minimize wait times.',
  },
  {
    id: 'faq-cancel-reschedule',
    category: 'appointments',
    question: 'How can I cancel or reschedule a confirmed appointment?',
    answer:
      'Every confirmed booking generates a signed appointment slip with a cancellation link so you can release your slot if plans change. You may also call the clinic directly at 099486 04141 to reschedule.',
  },
  {
    id: 'faq-first-visit',
    category: 'care',
    question: 'What happens during a first dental consultation?',
    answer:
      'Dr. Saravan Kumar Vemula, BDS conducts an oral examination, listens to your symptoms or concerns, explains clear treatment options and expected visit counts, and answers your questions before any procedure begins.',
  },
  {
    id: 'faq-sterilization',
    category: 'care',
    question: 'What infection-control and sterilization practices are followed?',
    answer:
      'Instruments are cleaned and sterilized between patients, disposable items are used where clinically appropriate, and operatories are sanitized between appointments as part of routine clinic protocol.',
  },
  {
    id: 'faq-urgent-pain',
    category: 'care',
    question: 'What should I do if I have severe tooth pain or swelling?',
    answer:
      'For urgent toothache, swelling, or dental trauma during clinic hours (Mon–Sat 9:00 AM – 8:00 PM, Sun 10:30 AM – 3:00 PM), please call 099486 04141 directly so the clinic desk can guide you on the earliest available care.',
  },
  {
    id: 'faq-privacy-data',
    category: 'privacy',
    question: 'How is my booking information stored and protected?',
    answer:
      'Your appointment details are used solely to coordinate your dental visit, prevent double-booking, and optionally send your appointment confirmation. We do not store patient booking records in browser localStorage or sell patient contact details.',
  },
];

export const PRIVACY_SECTIONS: PolicySection[] = [
  {
    id: 'privacy-collection',
    title: '1. Information We Collect',
    paragraphs: [
      'When you book an appointment or submit a contact inquiry on the Krishna Dental Clinic website, we collect only the information needed to coordinate your visit and respond to your request.',
    ],
    bullets: [
      'Appointment details: patient name, mobile phone number, optional email address, optional age/gender/city/state, preferred visit date, time slot, and reason for visit.',
      'Contact inquiry details: name, phone number, optional email address, inquiry subject, and message.',
      'Operational metadata: hashed network rate-limiting tokens used strictly to prevent automated spam and duplicate-booking abuse.',
    ],
  },
  {
    id: 'privacy-use',
    title: '2. How Your Information Is Used',
    paragraphs: [
      'Your details are used strictly for clinic operations and patient communication:',
    ],
    bullets: [
      'Confirming, managing, or cancelling your scheduled 30-minute dental appointment.',
      'Sending optional appointment confirmation or cancellation emails when you provide an email address.',
      'Generating your signed appointment slip PDF and single-purpose cancellation link.',
      'Responding to clinic inquiries submitted through the Contact page.',
    ],
  },
  {
    id: 'privacy-storage',
    title: '3. Browser Storage, Cookies & Third-Party Sharing',
    paragraphs: [
      'We design this website to minimize client-side data exposure:',
    ],
    bullets: [
      'Theme preference (Light Clinical Teal or Dark Obsidian) is stored locally in your browser so your display preference persists across visits.',
      'Patient appointment details and clinical notes are never stored in browser localStorage.',
      'We do not use third-party advertising trackers or sell or rent patient information.',
      'Staff, doctor, and admin portals use strict HTTP-only session cookies and role-based access control.',
    ],
  },
  {
    id: 'privacy-retention',
    title: '4. Retention & Patient Requests',
    paragraphs: [
      'Routine expired booking metadata is subject to clinic retention controls, while clinical care records are preserved in accordance with clinic recordkeeping responsibilities. To request a correction or ask about your appointment records, please contact Krishna Dental Clinic directly.',
    ],
  },
];

export const TERMS_SECTIONS: PolicySection[] = [
  {
    id: 'terms-educational',
    title: '1. Educational Information vs. Clinical Advice',
    paragraphs: [
      'Content on the Krishna Dental Clinic website—including treatment descriptions, FAQs, and clinical philosophy notes—is provided for general patient education only. It does not constitute a dental diagnosis or personalized treatment plan.',
      'All clinical recommendations, procedure suitability, and visit estimates are determined only after an in-person oral examination by Dr. Saravan Kumar Vemula, BDS.',
    ],
  },
  {
    id: 'terms-appointments',
    title: '2. Appointment Scheduling & Cancellations',
    paragraphs: [
      'Online bookings reserve a 30-minute consultation slot during published clinic hours (Mon–Sat: 9:00 AM – 8:00 PM; Sun: 10:30 AM – 3:00 PM).',
    ],
    bullets: [
      'To keep slots fair for all patients, online booking limits apply per mobile number and per day.',
      'If you cannot attend, please cancel promptly using the signed link on your appointment slip or by calling 099486 04141.',
      'No advance online payment is collected through this website; applicable clinical charges are handled at the clinic.',
    ],
  },
  {
    id: 'terms-emergencies',
    title: '3. Urgent & Emergency Dental Concerns',
    paragraphs: [
      'Do not rely on website contact forms or online booking messages for urgent medical or dental emergencies such as uncontrolled bleeding, facial trauma, or severe swelling affecting breathing or swallowing. Seek immediate in-person emergency medical care or call the clinic directly during operating hours.',
    ],
  },
  {
    id: 'terms-acceptable-use',
    title: '4. Acceptable Website Use',
    paragraphs: [
      'You agree to provide accurate contact information when booking appointments or submitting inquiries and not to attempt automated scraping, bulk slot reservation, or unauthorized access to clinic staff portals.',
    ],
  },
];
