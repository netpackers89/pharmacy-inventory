import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { manufacturersAPI } from '../services/api';
import { useToast } from '../context/ToastContext';
import { getCountryName } from './CountrySelect';
import './MedicineMasterFields.css';

const normalizeName = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();

export const ManufacturerPicker = ({
  value = '',
  onChange,
  onCountryCodeChange,
  onCountryNameChange,
  required = false,
}) => {
  const { toast } = useToast();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef(null);
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const fieldId = useId();
  const normalizedQuery = normalizeName(query);

  const matches = useMemo(() => {
    const seen = new Set();
    return items.filter((item) => {
      const nameKey = normalizeName(item.name);
      const countryKey = String(item.country_code || item.country || '').trim().toLocaleLowerCase();
      const key = `${nameKey}\u0000${countryKey}`;
      if (!nameKey || seen.has(key)) return false;
      seen.add(key);
      return !normalizedQuery || nameKey.includes(normalizedQuery);
    }).slice(0, 12);
  }, [items, normalizedQuery]);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      manufacturersAPI.getAll(normalizedQuery ? { search: normalizedQuery } : undefined)
        .then((response) => {
          if (!cancelled) setItems(Array.isArray(response.data) ? response.data : []);
        })
        .catch((error) => {
          if (!cancelled) toastRef.current.error(error.response?.data?.error || 'Could not load previous manufacturer details.');
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, normalizedQuery ? 120 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [normalizedQuery]);

  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsideClick = (event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [open]);

  const selectManufacturer = (manufacturer) => {
    onChange(manufacturer.name);
    onCountryCodeChange(manufacturer.country_code || '');
    onCountryNameChange(manufacturer.country || getCountryName(manufacturer.country_code) || '');
    setQuery('');
    setOpen(false);
  };

  const handleKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      setActiveIndex((index) => {
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        return Math.max(0, Math.min(matches.length - 1, index + offset));
      });
    } else if (event.key === 'Enter' && open && matches[activeIndex]) {
      event.preventDefault();
      selectManufacturer(matches[activeIndex]);
    } else if (event.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div className="master-field manufacturer-picker" ref={rootRef}>
      <label htmlFor={fieldId}>Manufacturer name{required ? ' *' : ''}</label>
      <input
        id={fieldId}
        className="form-control"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={`${fieldId}-options`}
        aria-activedescendant={open && matches[activeIndex] ? `${fieldId}-manufacturer-${activeIndex}` : undefined}
        autoComplete="off"
        maxLength={150}
        required={required}
        value={open ? query : value}
        placeholder="Type or search previous manufacturers"
        onFocus={() => {
          setQuery('');
          setActiveIndex(0);
          setOpen(true);
        }}
        onChange={(event) => {
          const nextValue = event.target.value;
          setQuery(nextValue);
          setActiveIndex(0);
          setOpen(true);
          onChange(nextValue);
          onCountryCodeChange('');
          onCountryNameChange('');
        }}
        onKeyDown={handleKeyDown}
      />
      {open && (
        <div className="master-combobox__menu" id={`${fieldId}-options`} role="listbox" aria-label="Previous manufacturer details">
          {loading && <p className="master-combobox__empty">Searching saved medicine records…</p>}
          {!loading && matches.map((item, index) => (
            <button
              type="button"
              role="option"
              id={`${fieldId}-manufacturer-${index}`}
              aria-selected={normalizeName(item.name) === normalizeName(value)}
              className={`master-combobox__option ${index === activeIndex ? 'is-active' : ''}`}
              key={`${normalizeName(item.name)}-${item.country_code || item.country || 'unknown'}`}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => selectManufacturer(item)}
            >
              <span>{item.name}</span>
              <small>{item.country || getCountryName(item.country_code) || item.country_code || 'Country not recorded'}</small>
            </button>
          ))}
          {!loading && !matches.length && (
            <p className="master-combobox__empty">
              {normalizedQuery ? 'No previous match. Save this name and country with the medicine.' : 'No previous manufacturer details yet.'}
            </p>
          )}
        </div>
      )}
      <small className="form-hint">New manufacturer details are remembered automatically when you save the medicine.</small>
    </div>
  );
};
