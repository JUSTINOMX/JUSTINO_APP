export const normalizeKnownJurisdiction = (val?: string | null): string | null => {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (
    !trimmed ||
    trimmed.toLowerCase() === 'por definir' ||
    trimmed.toLowerCase() === 'nacional / méxico' ||
    trimmed.toLowerCase() === 'nacional / mexico' ||
    trimmed.toLowerCase() === 'nacional / por definir'
  ) {
    return null;
  }
  return trimmed;
};

// --- VALIDACIÓN DOCUMENTAL ANTI-PLACEHOLDERS, JURISDICCIÓN E IDENTIDAD ---
export const validateDocumentContent = (
  content: string,
  title?: string,
  caseContext?: {
    expectedJurisdiction?: { state?: string | null; city?: string | null };
    expectedIdentity?: { full_name?: string | null };
    structuredState?: any;
  }
): { isValid: boolean; missingFields: string[]; reason?: string } => {
  const missingFields: string[] = [];

  if (!content || content.trim().length < 120) {
    return {
      isValid: false,
      missingFields: ["Extensión insuficiente para un escrito formal"],
      reason: "El escrito es demasiado breve para cumplir con la estructura forense legal requerida."
    };
  }

  // 1. Detectar corchetes de relleno [ ... ]
  const bracketMatches = content.match(/\[[^\]\n]+\]/g);
  if (bracketMatches && bracketMatches.length > 0) {
    const offending = bracketMatches.filter(b =>
      !b.toLowerCase().includes('documento_oficial') &&
      !b.toLowerCase().includes('archivo') &&
      !b.toLowerCase().includes('evidencia')
    );
    if (offending.length > 0) {
      offending.forEach(b => missingFields.push(`Placeholder: ${b}`));
    }
  }

  // 2. Detectar textos de relleno conocidos sin corchetes
  const commonPlaceholders = [
    { pattern: /\bTU CALLE\b/i, name: "Calle y número del promovente" },
    { pattern: /\bTU N[UÚ]MERO\b/i, name: "Número exterior/interior" },
    { pattern: /\bTU COLONIA\b/i, name: "Colonia del domicilio" },
    { pattern: /\bTU C\.?P\.?\b/i, name: "Código Postal" },
    { pattern: /\bPOR DEFINIR\b/i, name: "Dato sin definir" },
    { pattern: /\bNOMBRE DEL DEMANDADO\b/i, name: "Nombre del demandado" },
    { pattern: /\bDOMICILIO DEL DEMANDADO\b/i, name: "Domicilio del demandado" },
    { pattern: /\bFECHA DE HOY\b/i, name: "Fecha de emisión" },
    { pattern: /\bNOMBRE COMPLETO\b/i, name: "Nombre completo" }
  ];

  for (const item of commonPlaceholders) {
    if (item.pattern.test(content) || (title && item.pattern.test(title))) {
      missingFields.push(item.name);
    }
  }

  // 3. Validación de fecha temporal (Bloquear fechas de entrenamiento como mayo de 2024)
  const legacyDateRegex = /\b(?:23 de mayo de 2024|mayo de 2024|mayo 2024|2024\b)/i;
  const proemioClosing = content.slice(-300);
  if (legacyDateRegex.test(proemioClosing)) {
    missingFields.push("Fecha de emisión inválida (Se detectó año 2024 en lugar del año en curso 2026)");
  }

  // 4. Validación general de Jurisdicción
  const rawTargetState = caseContext?.expectedJurisdiction?.state || caseContext?.structuredState?.jurisdiction?.state;
  const targetState = normalizeKnownJurisdiction(rawTargetState);
  const targetStateLower = targetState ? targetState.toLowerCase() : '';
  const isCdmxCase =
    targetStateLower.includes('ciudad de méxico') ||
    targetStateLower.includes('ciudad de mexico') ||
    targetStateLower.includes('cdmx') ||
    targetStateLower.includes('distrito federal');

  if (targetState && !isCdmxCase && !targetStateLower.includes('nacional')) {
    const cdmxViolations = [
      "ciudad de méxico",
      "cdmx",
      "distrito federal",
      "tribunal superior de justicia de la ciudad de méxico",
      "código civil para el distrito federal"
    ];
    const contentLower = content.toLowerCase();
    for (const v of cdmxViolations) {
      if (contentLower.includes(v)) {
        missingFields.push(`Inconsistencia de Jurisdicción: El documento cita "${v}" pero la jurisdicción formal del caso es ${targetState}`);
        break;
      }
    }
  }

  // 5. Validación de Identidad
  const targetFullName = caseContext?.expectedIdentity?.full_name || caseContext?.structuredState?.identity?.full_name;
  if (targetFullName && targetFullName.length > 3 && targetFullName !== 'Usuario') {
    const contentLower = content.toLowerCase();
    const nameLower = targetFullName.toLowerCase();
    if (!contentLower.includes(nameLower)) {
      missingFields.push(`Inconsistencia de Identidad: El documento no individualiza a la promovente titular "${targetFullName}"`);
    }
  }

  // 6. Validación de Hechos de Gastos
  const isExact100 = caseContext?.structuredState?.expenses?.is_exact_100_percent;
  if (isExact100 === false) {
    const claimsExact100Regex = /\b(?:100% de los gastos|cien por ciento de los gastos|la totalidad del 100%|el 100% de las necesidades)\b/i;
    if (claimsExact100Regex.test(content)) {
      missingFields.push("Inconsistencia en gastos: El escrito afirma el '100% de los gastos' cuando la promovente sólo declaró cubrir 'prácticamente todos' sin cuantificación exacta");
    }
  }

  // 7. Validación de Filiación e Inspección de Acta
  const birthCertInspected = caseContext?.structuredState?.paternity_filiation?.birth_certificate_inspected;
  if (birthCertInspected === false) {
    const claimsPaternityEstablishedRegex = /\b(?:se acredita la filiaci[oó]n con el acta de nacimiento debidamente cotejada|con el acta de nacimiento agregada que demuestra el reconocimiento formal)\b/i;
    if (claimsPaternityEstablishedRegex.test(content)) {
      missingFields.push("Inconsistencia en filiación: El acta de nacimiento solo ha sido mencionada y no se encuentra cotejada ni inspeccionada físicamente");
    }
  }

  // 8. Proporcionalidad vs Porcentaje Fijo de Pensión
  const fixedPercentageRegex = /\b(?:la ley (?:fija|impone|obliga a|establece) un (?:30%|40%|35%)|fijar el 30% obligatorio|fijar el 40% forzoso)\b/i;
  if (fixedPercentageRegex.test(content)) {
    missingFields.push("Error de fundamentación: La pensión alimenticia en México se rige por el principio de proporcionalidad, no por porcentajes fijos automáticos");
  }

  // 9. Domicilio del Demandado Desconocido
  const counterpartyAddressStatus = caseContext?.structuredState?.counterparty_details?.address_status;
  if (counterpartyAddressStatus === 'unknown') {
    const fictitiousAddrRegex = /\b(?:con domicilio en calle [^\n]+|con domicilio conocido en [^\n]+)\b/i;
    const hasSearchPetition = /\b(?:oficios? de b[uú]squeda|solicito girar oficio|al instituto nacional electoral|al imss|al sat|notificaci[oó]n por edictos)\b/i.test(content);
    if (!hasSearchPetition && fictitiousAddrRegex.test(content)) {
      missingFields.push("Inconsistencia procesal: El domicilio del demandado es desconocido; el escrito debe solicitar formalmente oficios de localización (INE/SAT/IMSS) o emplazamiento por edictos");
    }
  }

  return {
    isValid: missingFields.length === 0,
    missingFields,
    reason: missingFields.length > 0
      ? `El documento contiene datos pendientes o inconsistencias: ${missingFields.join(', ')}`
      : undefined
  };
};
