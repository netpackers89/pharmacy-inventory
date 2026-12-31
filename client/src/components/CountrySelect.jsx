import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { COUNTRIES } from '../data/countries';
import './MedicineMasterFields.css';

const countryNameByCode = new Map(COUNTRIES.map(([code, name]) => [code, name]));
const countryCodeByName = new Map(COUNTRIES.map(([code, name]) => [name.toLocaleLowerCase(), code]));

const countryFlag = (code) => [...String(code || '').toUpperCase()]
  .map((letter) => String.fromCodePoint(letter.charCodeAt(0) + 127397))
  .join('');

export const getCountryName = (countryCode) =>
  countryNameByCode.get(String(countryCode || '').toUpperCase()) || '';

export const getCountryCode = (countryName) =>
  countryCodeByName.get(String(countryName || '').trim().toLocaleLowerCase()) || '';

export const CountrySelect = ({
  countryCode = '',
  legacyCountry = '',
  onChange,
  required = false,
  label = 'Country of manufacture',
}) => {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef(null);
  const fieldId = useId();
  const selectedName = getCountryName(countryCode) || legacyCountry;

  const matches = useMemo(() => {
    const search = query.trim().toLocaleLowerCase();
    const countries = search
      ? COUNTRIES.filter(([code, name]) =>
          name.toLocaleLowerCase().includes(search) || code.toLowerCase().includes(search))
      : COUNTRIES;
    return [...countries]
      .sort(([codeA, nameA], [codeB, nameB]) => {
        if (!search && (codeA === 'ET' || codeB === 'ET')) return codeA === 'ET' ? -1 : 1;
        return nameA.localeCompare(nameB);
      })
      .slice(0, search ? 12 : 10);
  }, [query]);

  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsideClick = (event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [open]);

  const selectCountry = ([code]) => {
    onChange(code);
    setQuery('');
    setOpen(false);
  };

  const handleKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) setOpen(true);
      setActiveIndex((index) => {
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        return Math.max(0, Math.min(matches.length - 1, index + offset));
      });
    } else if (event.key === 'Enter' && open && matches[activeIndex]) {
      event.preventDefault();
      selectCountry(matches[activeIndex]);
    } else if (event.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div className="master-field" ref={rootRef}>
      <label htmlFor={fieldId}>{label}{required ? ' *' : ''}</label>
      <div className="master-combobox">
        <span className="master-combobox__flag" aria-hidden="true">
          {countryCode ? countryFlag(countryCode) : '🌐'}
        </span>
        <input
          id={fieldId}
          className="form-control"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={`${fieldId}-options`}
          aria-activedescendant={open && matches[activeIndex] ? `${fieldId}-option-${matches[activeIndex][0]}` : undefined}
          autoComplete="off"
          required={required && !countryCode}
          value={open ? query : selectedName}
          placeholder="Search country name or ISO code"
          onFocus={() => {
            setQuery('');
            setActiveIndex(0);
            setOpen(true);
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
            setOpen(true);
            if (countryCode) onChange('');
          }}
          onKeyDown={handleKeyDown}
        />
      </div>
      {open && (
        <div className="master-combobox__menu" id={`${fieldId}-options`} role="listbox" aria-label="Countries">
          {matches.length ? matches.map((country, index) => (
            <button
              type="button"
              id={`${fieldId}-option-${country[0]}`}
              role="option"
              aria-selected={country[0] === countryCode}
              className={`master-combobox__option ${index === activeIndex ? 'is-active' : ''}`}
              key={country[0]}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => selectCountry(country)}
            >
              <span aria-hidden="true">{countryFlag(country[0])}</span>
              <span>{country[1]}</span>
              <code>{country[0]}</code>
            </button>
          )) : <p className="master-combobox__empty">No matching country. Search by name or ISO alpha-2 code.</p>}
        </div>
      )}
      {countryCode && <small className="form-hint">ISO 3166-1 alpha-2 · {countryCode}</small>}
    </div>
  );
};
