import { useState, type InputHTMLAttributes } from 'react';

// Numeric forms calculate with Number('') === 0. Keep the edit state separate
// so clearing the field stays blank and native required validation still runs.
export function NumberField({ value, onChange, onFocus, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  const [cleared, setCleared] = useState(false);
  if (cleared && value !== 0) setCleared(false);
  return <input {...props} type="number" value={cleared && value === 0 ? '' : value}
    onFocus={event => {
      if (event.currentTarget.value === '0') event.currentTarget.select();
      onFocus?.(event);
    }}
    onChange={event => {
      setCleared(event.currentTarget.value === '');
      onChange?.(event);
    }}
  />;
}
