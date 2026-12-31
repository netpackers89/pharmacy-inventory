const normalizeIsoDate = (value) => {
  const input = String(value || '').trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T)/.exec(input);
  let yearText;
  let monthText;
  let dayText;

  if (iso) {
    [, yearText, monthText, dayText] = iso;
  } else {
    const slashDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(input);
    if (!slashDate) return null;
    const [, firstText, secondText, slashYear] = slashDate;
    const first = Number(firstText);
    const second = Number(secondText);
    yearText = slashYear;
    if (first > 12 && second <= 12) {
      dayText = firstText;
      monthText = secondText;
    } else {
      monthText = firstText;
      dayText = secondText;
    }
  }

  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (year < 1 || year > 9999) return null;
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);

  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day) {
    return null;
  }

  return `${yearText}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

module.exports = { normalizeIsoDate };
