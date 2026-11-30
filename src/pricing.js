export function calculateQuote({ profile, serviceId, durationSec = 15, quantity = 1, addonIds = [], currency = 'USD', irrRate = 68000 }) {
  const services = profile?.pricing?.services || [];
  const addonsList = profile?.pricing?.addons || [];

  const service = services.find((s) => s.id === serviceId) || services[0];
  if (!service) {
    return {
      serviceName: 'Custom Project',
      baseUsd: 250,
      extrasUsd: 0,
      addonsUsd: 0,
      totalUsd: 250,
      turnaroundDays: 3,
      breakdown: [],
    };
  }

  let baseUsd = Number(service.basePrice || 0);
  let extrasUsd = 0;
  const breakdown = [{ label: `${service.name} (${service.unit})`, amountUsd: baseUsd }];

  if (service.id === 'ai-real-video' || service.id === 'ai-animation') {
    const dur = Math.max(15, Number(durationSec) || 15);
    const extraBlocks = Math.max(0, Math.ceil((dur - 15) / 15));
    if (extraBlocks > 0) {
      extrasUsd = extraBlocks * Number(service.extraUnitPrice || 0);
      breakdown.push({
        label: `Extended duration (+${extraBlocks * 15}s)`,
        amountUsd: extrasUsd,
      });
    }
  } else if (service.id === 'ai-poster') {
    const qty = Math.max(1, Number(quantity) || 1);
    if (qty >= 4) {
      const packs = Math.floor(qty / 4);
      const rem = qty % 4;
      baseUsd = packs * Number(service.extraUnitPrice || 220) + rem * Number(service.basePrice || 80);
      breakdown[0] = { label: `${qty}x AI Posters & Key Visuals (bundle rate)`, amountUsd: baseUsd };
    } else if (qty > 1) {
      baseUsd = qty * Number(service.basePrice || 80);
      breakdown[0] = { label: `${qty}x AI Posters & Key Visuals`, amountUsd: baseUsd };
    }
  } else if (quantity > 1) {
    extrasUsd = (quantity - 1) * Number(service.extraUnitPrice || 0);
    if (extrasUsd > 0) {
      breakdown.push({ label: `Additional units (x${quantity - 1})`, amountUsd: extrasUsd });
    }
  }

  let subtotal = baseUsd + extrasUsd;
  let addonsUsd = 0;
  let rushApplied = false;

  for (const id of addonIds) {
    const addon = addonsList.find((a) => a.id === id);
    if (!addon) continue;
    if (addon.multiplier) {
      const fee = Math.round(subtotal * addon.multiplier);
      addonsUsd += fee;
      rushApplied = true;
      breakdown.push({ label: addon.name, amountUsd: fee });
    } else if (addon.price) {
      addonsUsd += addon.price;
      breakdown.push({ label: addon.name, amountUsd: addon.price });
    }
  }

  const totalUsd = Math.round(subtotal + addonsUsd);
  const turnaroundDays = rushApplied
    ? Math.max(1, Math.min(2, service.turnaroundDays || 2))
    : service.turnaroundDays || 3;

  const converted = convertCurrency(totalUsd, currency, irrRate);

  return {
    serviceId: service.id,
    serviceName: service.name,
    baseUsd,
    extrasUsd,
    addonsUsd,
    totalUsd,
    currency,
    convertedAmount: converted.amount,
    formattedTotal: converted.formatted,
    turnaroundDays,
    breakdown,
  };
}

export function convertCurrency(amountUsd, currency = 'USD', irrRate = 68000) {
  switch ((currency || 'USD').toUpperCase()) {
    case 'EUR': {
      const amt = Math.round(amountUsd * 0.92);
      return { amount: amt, formatted: `€${amt.toLocaleString('en-US')}` };
    }
    case 'USDT':
      return { amount: amountUsd, formatted: `${amountUsd.toLocaleString('en-US')} USDT` };
    case 'IRR':
    case 'TOMAN': {
      const toman = Math.round(amountUsd * irrRate);
      return { amount: toman, formatted: `${toman.toLocaleString('en-US')} Toman` };
    }
    default:
      return { amount: amountUsd, formatted: `$${amountUsd.toLocaleString('en-US')} USD` };
  }
}
