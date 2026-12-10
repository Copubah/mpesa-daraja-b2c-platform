function normalizeKenyanPhone(value) {
  const digits = String(value).replace(/[\s()-]/g, '');
  let normalized = digits.startsWith('+') ? digits.slice(1) : digits;
  if (/^0[17]\d{8}$/.test(normalized)) normalized = `254${normalized.slice(1)}`;
  if (!/^254[17]\d{8}$/.test(normalized)) {
    throw new Error('Phone number must be a Kenyan mobile number, e.g. 2547XXXXXXXX');
  }
  return normalized;
}
module.exports = { normalizeKenyanPhone };
