import React from 'react';

export type CompanyForm = {
  companyName: string; registrationNumber: string; kraPin: string; sector: string; county: string; address: string;
  contactName: string; email: string; phone: string; payday: string; employees: string;
};
export const EMPTY_COMPANY: CompanyForm = { companyName: '', registrationNumber: '', kraPin: '', sector: '', county: '', address: '', contactName: '', email: '', phone: '', payday: '28', employees: '' };

export const SECTORS = ['Internet and telecom (ISP)', 'Retail and wholesale', 'Transport and logistics', 'Manufacturing', 'Construction and real estate', 'Agriculture and food',
  'Health', 'Education', 'Hotels and tourism', 'Professional services', 'Security services', 'Energy', 'NGO or community', 'Other'];
export const COUNTIES = ['Baringo', 'Bomet', 'Bungoma', 'Busia', 'Elgeyo-Marakwet', 'Embu', 'Garissa', 'Homa Bay', 'Isiolo', 'Kajiado', 'Kakamega', 'Kericho', 'Kiambu', 'Kilifi',
  'Kirinyaga', 'Kisii', 'Kisumu', 'Kitui', 'Kwale', 'Laikipia', 'Lamu', 'Machakos', 'Makueni', 'Mandera', 'Marsabit', 'Meru', 'Migori', 'Mombasa', "Murang'a", 'Nairobi',
  'Nakuru', 'Nandi', 'Narok', 'Nyamira', 'Nyandarua', 'Nyeri', 'Samburu', 'Siaya', 'Taita-Taveta', 'Tana River', 'Tharaka-Nithi', 'Trans Nzoia', 'Turkana', 'Uasin Gishu',
  'Vihiga', 'Wajir', 'West Pokot'];

/** Company and contact details, used by the Register page and by staff when they upgrade an enquiry. */
export function CompanyFields({ form, set, payroll, dark = false, disabled = false }: {
  form: CompanyForm; set: (next: CompanyForm) => void; payroll: boolean; dark?: boolean; disabled?: boolean;
}) {
  const id = React.useId();
  const label = 'mb-1 block text-xs font-semibold ' + (dark ? 'text-white' : 'text-[#5B4D72]');
  const input = 'min-h-11 w-full rounded-xl px-3 text-base sm:text-sm ' + (dark ? 'border border-white/20 bg-[#e8f0fe] text-[#132a47] placeholder-slate-500' : 'border border-[#D8CFE6] bg-white text-[#1A0D2E]');
  const field = (key: keyof CompanyForm, text: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}, wide = false) => (
    <div className={wide ? 'sm:col-span-2' : ''}>
      <label htmlFor={id + key} className={label}>{text}</label>
      <input id={id + key} required disabled={disabled} className={input} value={form[key]} onChange={(e) => set({ ...form, [key]: e.target.value })} {...extra} />
    </div>
  );
  const select = (key: 'sector' | 'county', text: string, options: string[]) => (
    <div>
      <label htmlFor={id + key} className={label}>{text}</label>
      <select id={id + key} required disabled={disabled} className={input} value={form[key]} onChange={(e) => set({ ...form, [key]: e.target.value })}>
        <option value="">Choose</option>
        {(form[key] && !options.includes(form[key]) ? [form[key], ...options] : options).map((o) => <option key={o}>{o}</option>)}
      </select>
    </div>
  );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {field('companyName', 'Registered company name', { maxLength: 160, autoComplete: 'organization' }, true)}
      {field('registrationNumber', 'Registration number', { maxLength: 40, placeholder: 'As on the certificate' })}
      {field('kraPin', 'Company KRA PIN', { maxLength: 11, placeholder: 'P051234567A', autoCapitalize: 'characters' })}
      {select('sector', 'Type of business', SECTORS)}
      {select('county', 'County', COUNTIES)}
      {field('address', 'Physical address', { maxLength: 200, placeholder: 'Building, street, town' }, true)}
      {field('contactName', 'Contact person', { maxLength: 120, autoComplete: 'name' }, true)}
      {field('email', 'Email', { type: 'email', maxLength: 254, autoComplete: 'email' })}
      {field('phone', 'Mobile number', { type: 'tel', maxLength: 16, placeholder: '0712 345 678', autoComplete: 'tel' })}
      {payroll && field('employees', 'Number of employees', { type: 'number', min: 1, max: 1000000, inputMode: 'numeric' })}
      {payroll && field('payday', 'Payday (day of the month)', { type: 'number', min: 1, max: 31, inputMode: 'numeric' })}
    </div>
  );
}
