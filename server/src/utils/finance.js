function isCurrencyAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) &&
    Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-7;
}

module.exports = { isCurrencyAmount };
