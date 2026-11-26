/**
 * JUSTINO AI LEGAL // MOTOR DE NORMALIZACIÓN GEOGRÁFICA Y JURISDICCIONAL PARA MÉXICO
 * Cubre las 32 entidades federativas y sus principales cabeceras/municipios.
 * Distingue:
 * 1. Residencia personal del usuario.
 * 2. Ubicación del inmueble, centro laboral o lugar de los hechos.
 * 3. Domicilio procesal para notificaciones.
 * 4. Entidad federativa y circunscripción potencialmente competente.
 */

export interface NormalizedGeoLocation {
  state: string | null;
  city: string | null;
  rawTextMatch: string;
}

export interface CaseGeoContext {
  user_residence: {
    state: string | null;
    city: string | null;
    raw_statement: string | null;
  };
  facts_or_property_location: {
    state: string | null;
    city: string | null;
    entity_type: 'inmueble_arrendado' | 'centro_trabajo' | 'lugar_hechos' | 'general' | null;
    raw_statement: string | null;
  };
  procedural_domicile: {
    full_address: string | null;
    state: string | null;
    city: string | null;
    postal_code: string | null;
    is_reserved: boolean;
  };
  potential_jurisdiction: {
    state: string | null;
    city: string | null;
    basis: 'lugar_inmueble' | 'fuente_trabajo' | 'residencia_acreedor' | 'declaracion_usuario' | 'por_confirmar';
    confirmed: boolean;
  };
  uncertainties: string[];
  contradictions: string[];
}

// Catálogo canónico de las 32 entidades federativas de México y sus alias
export const MEXICAN_STATES: Record<string, { canonical: string; aliases: RegExp; majorCities: Record<string, string> }> = {
  aguascalientes: {
    canonical: 'Aguascalientes',
    aliases: /\b(aguascalientes|ags\.?)\b/i,
    majorCities: { aguascalientes: 'Aguascalientes', 'jesus maria': 'Jesús María', calvillo: 'Calvillo' }
  },
  baja_california: {
    canonical: 'Baja California',
    aliases: /\b(baja\s+california(?!\s+sur)|bc)\b/i,
    majorCities: { tijuana: 'Tijuana', mexicali: 'Mexicali', ensenada: 'Ensenada', rosarito: 'Playas de Rosarito', tecate: 'Tecate' }
  },
  baja_california_sur: {
    canonical: 'Baja California Sur',
    aliases: /\b(baja\s+california\s+sur|bcs)\b/i,
    majorCities: { 'la paz': 'La Paz', 'los cabos': 'Los Cabos', 'cabo san lucas': 'Cabo San Lucas', 'san jose del cabo': 'San José del Cabo' }
  },
  campeche: {
    canonical: 'Campeche',
    aliases: /\b(campeche|camp\.?)\b/i,
    majorCities: { campeche: 'Campeche', 'ciudad del carmen': 'Ciudad del Carmen', carmen: 'Ciudad del Carmen' }
  },
  chiapas: {
    canonical: 'Chiapas',
    aliases: /\b(chiapas|chis\.?)\b/i,
    majorCities: { 'tuxtla gutierrez': 'Tuxtla Gutiérrez', tuxtla: 'Tuxtla Gutiérrez', 'san cristobal': 'San Cristóbal de las Casas', tapachula: 'Tapachula' }
  },
  chihuahua: {
    canonical: 'Chihuahua',
    aliases: /\b(chihuahua|chih\.?)\b/i,
    majorCities: { chihuahua: 'Chihuahua', 'ciudad juarez': 'Ciudad Juárez', juarez: 'Ciudad Juárez', delicias: 'Delicias', cuauhtemoc: 'Cuauhtémoc', parral: 'Parral' }
  },
  cdmx: {
    canonical: 'Ciudad de México',
    aliases: /\b(ciudad\s+de\s+m[eé]xico|cdmx|distrito\s+federal|d\.?f\.?)\b/i,
    majorCities: {
      cuauhtemoc: 'Alcaldía Cuauhtémoc',
      'benito juarez': 'Alcaldía Benito Juárez',
      'miguel hidalgo': 'Alcaldía Miguel Hidalgo',
      coyoacan: 'Alcaldía Coyoacán',
      iztapalapa: 'Alcaldía Iztapalapa',
      tlalpan: 'Alcaldía Tlalpan',
      'alvaro obregon': 'Alcaldía Álvaro Obregón',
      azcapotzalco: 'Alcaldía Azcapotzalco'
    }
  },
  coahuila: {
    canonical: 'Coahuila',
    aliases: /\b(coahuila(?:\s+de\s+zaragoza)?|coah\.?)\b/i,
    majorCities: { saltillo: 'Saltillo', torreon: 'Torreón', monclova: 'Monclova', 'piedras negras': 'Piedras Negras', 'ramos arizpe': 'Ramos Arizpe' }
  },
  colima: {
    canonical: 'Colima',
    aliases: /\b(colima|col\.?)\b/i,
    majorCities: { colima: 'Colima', manzanillo: 'Manzanillo', tecoman: 'Tecomán', 'villa de alvarez': 'Villa de Álvarez' }
  },
  durango: {
    canonical: 'Durango',
    aliases: /\b(durango|dgo\.?)\b/i,
    majorCities: { durango: 'Durango', 'gomez palacio': 'Gómez Palacio', lerdo: 'Lerdo' }
  },
  estado_de_mexico: {
    canonical: 'Estado de México',
    aliases: /\b(estado\s+de\s+m[eé]xico|edomex|edomx|m[eé]x\.?)\b/i,
    majorCities: { toluca: 'Toluca', metepec: 'Metepec', naucalpan: 'Naucalpan', tlalnepantla: 'Tlalnepantla', ecatepec: 'Ecatepec', nezahualcoyotl: 'Nezahualcóyotl', huixquilucan: 'Huixquilucan' }
  },
  guanajuato: {
    canonical: 'Guanajuato',
    aliases: /\b(guanajuato|gto\.?)\b/i,
    majorCities: { leon: 'León', irapuato: 'Irapuato', celaya: 'Celaya', guanajuato: 'Guanajuato', 'san miguel de allende': 'San Miguel de Allende', salamanca: 'Salamanca' }
  },
  guerrero: {
    canonical: 'Guerrero',
    aliases: /\b(guerrero|gro\.?)\b/i,
    majorCities: { acapulco: 'Acapulco', chilpancingo: 'Chilpancingo', iguala: 'Iguala', zihuatanejo: 'Zihuatanejo' }
  },
  hidalgo: {
    canonical: 'Hidalgo',
    aliases: /\b(hidalgo|hgo\.?)\b/i,
    majorCities: { pachuca: 'Pachuca', tulancingo: 'Tulancingo', tula: 'Tula' }
  },
  jalisco: {
    canonical: 'Jalisco',
    aliases: /\b(jalisco|jal\.?)\b/i,
    majorCities: { guadalajara: 'Guadalajara', zapopan: 'Zapopan', tlaquepaque: 'San Pedro Tlaquepaque', tonala: 'Tonalá', tlajomulco: 'Tlajomulco de Zúñiga', 'puerto vallarta': 'Puerto Vallarta' }
  },
  michoacan: {
    canonical: 'Michoacán',
    aliases: /\b(michoac[aá]n(?:\s+de\s+ocampo)?|mich\.?)\b/i,
    majorCities: { morelia: 'Morelia', uruapan: 'Uruapan', zamora: 'Zamora', 'lazaro cardenas': 'Lázaro Cárdenas' }
  },
  morelos: {
    canonical: 'Morelos',
    aliases: /\b(morelos|mor\.?)\b/i,
    majorCities: { cuernavaca: 'Cuernavaca', jiutepec: 'Jiutepec', cuautla: 'Cuautla' }
  },
  nayarit: {
    canonical: 'Nayarit',
    aliases: /\b(nayarit|nay\.?)\b/i,
    majorCities: { tepic: 'Tepic', 'bahia de banderas': 'Bahía de Banderas' }
  },
  nuevo_leon: {
    canonical: 'Nuevo León',
    aliases: /\b(nuevo\s+le[oó]n|nl)\b/i,
    majorCities: { monterrey: 'Monterrey', 'san pedro': 'San Pedro Garza García', 'san pedro garza garcia': 'San Pedro Garza García', guadalupe: 'Guadalupe', apodaca: 'Apodaca', 'san nicolas': 'San Nicolás de los Garza', 'santa catarina': 'Santa Catarina' }
  },
  oaxaca: {
    canonical: 'Oaxaca',
    aliases: /\b(oaxaca|oax\.?)\b/i,
    majorCities: { oaxaca: 'Oaxaca de Juárez', 'salina cruz': 'Salina Cruz', juchitan: 'Juchitán', tuxtepec: 'San Juan Bautista Tuxtepec', huatulco: 'Huatulco' }
  },
  puebla: {
    canonical: 'Puebla',
    aliases: /\b(puebla|pue\.?)\b/i,
    majorCities: { puebla: 'Puebla', tehuacan: 'Tehuacán', cholula: 'San Andrés Cholula', 'san andres cholula': 'San Andrés Cholula', atlixco: 'Atlixco' }
  },
  queretaro: {
    canonical: 'Querétaro',
    aliases: /\b(quer[eé]taro|qro\.?)\b/i,
    majorCities: { queretaro: 'Santiago de Querétaro', 'san juan del rio': 'San Juan del Río', corregidora: 'Corregidora', 'el marques': 'El Marqués' }
  },
  quintana_roo: {
    canonical: 'Quintana Roo',
    aliases: /\b(quintana\s+roo|q\.?\s*roo)\b/i,
    majorCities: { cancun: 'Cancún', 'playa del carmen': 'Playa del Carmen', chetumal: 'Chetumal', cozumel: 'Cozumel', tulum: 'Tulum' }
  },
  san_luis_potosi: {
    canonical: 'San Luis Potosí',
    aliases: /\b(san\s+luis\s+potos[ií]|slp)\b/i,
    majorCities: { 'san luis potosi': 'San Luis Potosí', soledad: 'Soledad de Graciano Sánchez', 'ciudad valles': 'Ciudad Valles', matehuala: 'Matehuala' }
  },
  sinaloa: {
    canonical: 'Sinaloa',
    aliases: /\b(sinaloa|sin\.?)\b/i,
    majorCities: { culiacan: 'Culiacán', mazatlan: 'Mazatlán', 'los mochis': 'Los Mochis', guasave: 'Guasave' }
  },
  sonora: {
    canonical: 'Sonora',
    aliases: /\b(sonora|son\.?)\b/i,
    majorCities: { hermosillo: 'Hermosillo', 'ciudad obregon': 'Ciudad Obregón', obregon: 'Ciudad Obregón', nogales: 'Nogales', guaymas: 'Guaymas' }
  },
  tabasco: {
    canonical: 'Tabasco',
    aliases: /\b(tabasco|tab\.?)\b/i,
    majorCities: { villahermosa: 'Villahermosa', cardenas: 'Cárdenas', comalcalco: 'Comalcalco' }
  },
  tamaulipas: {
    canonical: 'Tamaulipas',
    aliases: /\b(tamaulipas|tamps\.?)\b/i,
    majorCities: { reynosa: 'Reynosa', matamoros: 'Matamoros', 'nuevo laredo': 'Nuevo Laredo', tampico: 'Tampico', 'ciudad victoria': 'Ciudad Victoria', victoria: 'Ciudad Victoria' }
  },
  tlaxcala: {
    canonical: 'Tlaxcala',
    aliases: /\b(tlaxcala|tlax\.?)\b/i,
    majorCities: { tlaxcala: 'Tlaxcala', apizaco: 'Apizaco', huamantla: 'Huamantla' }
  },
  veracruz: {
    canonical: 'Veracruz',
    aliases: /\b(veracruz(?:\s+de\s+ignacio\s+de\s+la\s+llave)?|ver\.?)\b/i,
    majorCities: { veracruz: 'Veracruz', xalapa: 'Xalapa', coatzacoalcos: 'Coatzacoalcos', 'poza rica': 'Poza Rica', cordoba: 'Córdoba', orizaba: 'Orizaba', 'boca del rio': 'Boca del Río' }
  },
  yucatan: {
    canonical: 'Yucatán',
    aliases: /\b(yucat[aá]n|yuc\.?)\b/i,
    majorCities: { merida: 'Mérida', progreso: 'Progreso', valladolid: 'Valladolid', tizimin: 'Tizimín' }
  },
  zacatecas: {
    canonical: 'Zacatecas',
    aliases: /\b(zacatecas|zac\.?)\b/i,
    majorCities: { zacatecas: 'Zacatecas', guadalupe: 'Guadalupe', fresnillo: 'Fresnillo' }
  }
};

/**
 * Normaliza y extrae ubicaciones de texto en cualquier estado mexicano.
 */
export function matchMexicanLocation(text: string): { state: string | null; city: string | null; rawMatch: string } | null {
  if (!text || typeof text !== 'string') return null;

  const normalized = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  // 1. Búsqueda por parejas explícitas "Ciudad, Estado" o "Ciudad en Estado"
  for (const [key, meta] of Object.entries(MEXICAN_STATES)) {
    for (const [cityKey, canonicalCity] of Object.entries(meta.majorCities)) {
      const cityNormalized = cityKey.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const pairRegex = new RegExp(`\\b${cityNormalized}\\b[\\s,]+(?:en|del?|en\\s+el\\s+estado\\s+de)?\\s*\\b(?:${key}|${meta.canonical.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")})\\b`, 'i');
      if (pairRegex.test(normalized)) {
        return {
          state: meta.canonical,
          city: canonicalCity,
          rawMatch: `${canonicalCity}, ${meta.canonical}`
        };
      }
    }
  }

  // 2. Búsqueda por Ciudad individual emblemática
  for (const [, meta] of Object.entries(MEXICAN_STATES)) {
    for (const [cityKey, canonicalCity] of Object.entries(meta.majorCities)) {
      const cityNormalized = cityKey.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const cityRegex = new RegExp(`\\b(?:en|vivo en|radico en|de|en la ciudad de|municipio de)\\s+${cityNormalized}\\b|\\b${cityNormalized}\\b`, 'i');
      if (cityRegex.test(normalized)) {
        return {
          state: meta.canonical,
          city: canonicalCity,
          rawMatch: canonicalCity
        };
      }
    }
  }

  // 3. Búsqueda por Entidad Federativa individual
  for (const [, meta] of Object.entries(MEXICAN_STATES)) {
    if (meta.aliases.test(text)) {
      return {
        state: meta.canonical,
        city: null,
        rawMatch: meta.canonical
      };
    }
  }

  return null;
}

/**
 * Extrae contexto geográfico granular distinguiendo residencia vs inmueble/trabajo vs fuero.
 */
export function extractGranularGeoContext(userTexts: string[], existingGeo?: Partial<CaseGeoContext>): CaseGeoContext {
  const result: CaseGeoContext = {
    user_residence: {
      state: existingGeo?.user_residence?.state || null,
      city: existingGeo?.user_residence?.city || null,
      raw_statement: existingGeo?.user_residence?.raw_statement || null
    },
    facts_or_property_location: {
      state: existingGeo?.facts_or_property_location?.state || null,
      city: existingGeo?.facts_or_property_location?.city || null,
      entity_type: existingGeo?.facts_or_property_location?.entity_type || null,
      raw_statement: existingGeo?.facts_or_property_location?.raw_statement || null
    },
    procedural_domicile: {
      full_address: existingGeo?.procedural_domicile?.full_address || null,
      state: existingGeo?.procedural_domicile?.state || null,
      city: existingGeo?.procedural_domicile?.city || null,
      postal_code: existingGeo?.procedural_domicile?.postal_code || null,
      is_reserved: existingGeo?.procedural_domicile?.is_reserved || false
    },
    potential_jurisdiction: {
      state: existingGeo?.potential_jurisdiction?.state || null,
      city: existingGeo?.potential_jurisdiction?.city || null,
      basis: existingGeo?.potential_jurisdiction?.basis || 'por_confirmar',
      confirmed: existingGeo?.potential_jurisdiction?.confirmed || false
    },
    uncertainties: [...(existingGeo?.uncertainties || [])],
    contradictions: [...(existingGeo?.contradictions || [])]
  };

  userTexts.forEach(text => {
    if (!text || typeof text !== 'string') return;

    // A. Detectar reserva expresa de domicilio
    if (/\b(no quiero dar mi domicilio|prefiero no dar mi direcci[oó]n|por ahora no quiero dar mi domicilio|no dar mi direcci[oó]n|prefiero no compartir mi domicilio|reservado por privacidad)\b/i.test(text)) {
      result.procedural_domicile.is_reserved = true;
    }

    // B. Detectar Residencia Personal ("vivo en...", "radico en...") delimitada por cláusula
    const residenceMatch = text.match(/\b(?:vivo en|radico en|resido en|mi casa particular est[aá] en|soy de)\s+([^,;.\n]+?(?=\s+(?:pero|y el|y la|aunque|sin embargo|$|[,;.])))/i) ||
      text.match(/\b(?:vivo en|radico en|resido en|mi casa particular est[aá] en|soy de)\s+([A-Za-z0-9áéíóúñÁÉÍÓÚÑ\s,.-]+)/i);

    if (residenceMatch) {
      const geo = matchMexicanLocation(residenceMatch[1]);
      if (geo) {
        result.user_residence.state = geo.state;
        result.user_residence.city = geo.city;
        result.user_residence.raw_statement = residenceMatch[0].trim();
      }
    }

    // C. Detectar Inmueble Arrendado o Ubicación del Conflicto ("el departamento en...", "el local que rento está en...", "la empresa en...")
    const leaseMatch = text.match(/\b(?:el departamento|la casa|el inmueble|el local|la propiedad|el inmueble rentado|el arrendamiento|el contrato)\s+(?:que rento\s+|que arriendo\s+|materia de\s+|de\s+|en\s+|est[aá]\s+(?:en\s+|ubicad[oa]\s+en\s+)?|ubicad[oa]\s+(?:en\s+)?)+([A-Za-z0-9áéíóúñÁÉÍÓÚÑ\s,.-]+)/i);
    const workMatch = text.match(/\b(?:la empresa|mi patr[oó]n|el centro de trabajo|las oficinas|la sucursal|trabajaba)\s+(?:est[aá]|ubicad[oa]|en)\s+([A-Za-z0-9áéíóúñÁÉÍÓÚÑ\s,.-]+)/i);

    if (leaseMatch) {
      const geo = matchMexicanLocation(leaseMatch[1]);
      if (geo) {
        result.facts_or_property_location.state = geo.state;
        result.facts_or_property_location.city = geo.city;
        result.facts_or_property_location.entity_type = 'inmueble_arrendado';
        result.facts_or_property_location.raw_statement = leaseMatch[0].trim();
      }
    } else if (workMatch) {
      const geo = matchMexicanLocation(workMatch[1]);
      if (geo) {
        result.facts_or_property_location.state = geo.state;
        result.facts_or_property_location.city = geo.city;
        result.facts_or_property_location.entity_type = 'centro_trabajo';
        result.facts_or_property_location.raw_statement = workMatch[0].trim();
      }
    }

    // D. Detección general si no hubo match específico pero el usuario indicó ubicación
    const generalGeo = matchMexicanLocation(text);
    if (generalGeo) {
      if (!result.user_residence.state && !result.facts_or_property_location.state) {
        result.user_residence.state = generalGeo.state;
        result.user_residence.city = generalGeo.city;
      }
    }

    // E. Detectar incertidumbre manifiesta del usuario sobre la jurisdicción
    if (/\b(no s[eé] qu[eé] juzgado|no s[eé] si corresponde a|tengo duda de qu[eé] ley aplica|no estoy segur[oa] de la ciudad|creo que es en)\b/i.test(text)) {
      const uncMsg = `Incertidumbre expresada por el usuario sobre autoridad o jurisdicción: "${text.slice(0, 100)}"`;
      if (!result.uncertainties.includes(uncMsg)) {
        result.uncertainties.push(uncMsg);
      }
    }
  });

  // F. Determinar Jurisdicción Potencial (Regla procesal fundada)
  // 1. Si hay inmueble arrendado especificado, prima la ubicación del inmueble (fórum rei sitae)
  if (result.facts_or_property_location.state) {
    result.potential_jurisdiction.state = result.facts_or_property_location.state;
    result.potential_jurisdiction.city = result.facts_or_property_location.city;
    result.potential_jurisdiction.basis = 'lugar_inmueble';
    result.potential_jurisdiction.confirmed = true;
  } 
  // 2. Si no, tomar la residencia declarada
  else if (result.user_residence.state) {
    result.potential_jurisdiction.state = result.user_residence.state;
    result.potential_jurisdiction.city = result.user_residence.city;
    result.potential_jurisdiction.basis = 'declaracion_usuario';
    result.potential_jurisdiction.confirmed = true;
  }

  // G. Detección de posibles contradicciones entre residencia e inmueble si difieren de estado
  if (
    result.user_residence.state && 
    result.facts_or_property_location.state && 
    result.user_residence.state !== result.facts_or_property_location.state
  ) {
    const diffMsg = `Usuario reside en ${result.user_residence.state} pero el inmueble o hecho se ubica en ${result.facts_or_property_location.state}`;
    if (!result.contradictions.includes(diffMsg)) {
      result.contradictions.push(diffMsg);
    }
  }

  return result;
}
