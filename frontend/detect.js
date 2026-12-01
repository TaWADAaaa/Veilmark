(function () {
  "use strict";

  const labels = Object.freeze({
    email: "Correo", name: "Nombre", dni: "DNI", tax: "CUIL / CUIT",
    phone: "Teléfono", address: "Dirección", passport: "Pasaporte",
    bank: "Dato bancario", birth: "Fecha de nacimiento", id: "Identificación", case: "Expediente",
    credential: "Dato de acceso"
  });

  const H = String.raw`[ \t\u00a0\u202f]`;
  const S = `${H}*`;
  const W = `${H}+`;
  const SOFT = `(?:${W}|${S}\\r?\\n${S})`;
  const START = String.raw`(?<![\p{L}\p{N}_])`;
  const END = String.raw`(?![\p{L}\p{N}_])`;
  const SEP = String.raw`[ .\u00a0\u202f\u2010-\u2015-]`;
  const DASH = String.raw`[\u2010-\u2015-]`;
  const WORD = String.raw`[\p{L}\p{M}]+(?:[’'-][\p{L}\p{M}]+)*`;
  const PROPER = String.raw`[\p{Lu}\p{Lt}][\p{L}\p{M}’'-]+`;
  const CONNECTOR = String.raw`(?:de|del|la|las|los|da|das|do|dos|di|du|y|van|von)`;
  const NAME_PART = `(?:${PROPER}|[\\p{Lu}]\\.)`;
  const NAME_NEXT = `(?:${CONNECTOR}${W}){0,3}${NAME_PART}`;
  const FIELD_SEP = `${S}(?:[:=#№–—-]${S})?`;
  const NUMBER_MARK = `(?:(?:n(?:ro|úm(?:ero)?|um(?:ero)?)?|no)(?:[.°º:#=]${S}|${W})(?:[.:=#º°]${S})?)?`;
  const FIELD_NAME = String.raw`nombres?(?:[ \t]+(?:y[ \t]+apellidos?|complet[oa]s?))?|apellidos?(?:[ \t]+y[ \t]+nombres?)?|(?:full[ \t]+|first[ \t]+|last[ \t]+|given[ \t]+)?name|surname|titular|destinatari[oa]|remitente|beneficiari[oa]|paciente|solicitante|firmante|responsable`;
  const FIELD_ADDRESS = `direcci[oó]n(?:${W}(?:postal|particular|personal|completa|declarada|registrada)){0,2}|domicilio(?:${W}(?:real|legal|particular|actual|postal|completo|declarado|registrado)){0,2}|address(?:${W}line(?:${W}[12])?)?|residencia`;
  const STREET = String.raw`(?:avenida|avda\.?|av\.?|calle|c\.|boulevard|bulevar|bv\.?|bvd\.?|pasaje|pje\.?|camino|ruta(?:[ \t]+(?:nacional|provincial))?|diagonal)`;
  const STREET_EN = String.raw`(?:st\.?|street|rd\.?|road|ave\.?|avenue|blvd\.?|boulevard|dr\.?|drive|ln\.?|lane|ct\.?|court|way|pl\.?|place|trl\.?|trail|terrace)`;
  const ADDRESS_TAIL = `(?:${S},?${S}(?:(?:piso|depto\\.?|dpto\\.?|departamento|apartamento|apto\\.?|apt\\.?|suite|unidad|uf|oficina|torre|lote|manzana|casa|bloque|sector|local|m[oó]dulo|escalera|edificio|km\\.?)${S}[\\p{L}\\d][\\p{L}\\d°º-]{0,5}|\\d{1,2}[°º](?:${S}[a-z])?|(?:c\\.?p\\.?a?\\.?|zip)${S}[:.]?${S}[a-z]?\\d{4,5}[a-z]{0,3})){0,5}`;
  const CONTACT_FIELD = String.raw`(?:mail|e-mail|email|correo(?:[ \t]+electr[oó]nico)?|tel[eé]fono|tel\.?|cel\.?|celular|whatsapp|m[oó]vil|phone|mobile|fax|d\.?n\.?i\.?|cuit|cuil|documento|pasaporte|passport|cbu|cvu|fecha[ \t]+de[ \t]+nacimiento|dob|nombre(?:s)?|apellido(?:s)?|direcci[oó]n|domicilio|address)`;

  function fold(value) {
    return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  }

  const firstNames = new Set(fold(`
    Aaron Abel Abigail Abril Adela Adolfo Adrián Adriana Agustín Agustina Ailén Aitana Alan Alba Alberto Aldana Alejandro Alejandra Alexis
    Alfredo Alicia Alma Álvaro Amanda Amalia Amelia Amparo Ana Andrea Andrés Ángel Ángela Ángeles Anita Antonio Antonella Antonia Ariel
    Arturo Augusto Aurora Axel Ayelén Bárbara Bautista Belén Benjamín Berta Bianca Braian Brian Bruno Camila Candelaria Carla Carlos
    Carmen Carolina Catalina Cecilia César Ciro Clara Claudia Claudio Constanza Cristian Cristina Cruz Damián Daniel Daniela Dante
    Darío David Débora Delfina Denise Diego Dolores Domingo Eduardo Elena Eliana Elisa Elvira Emiliano Emilio Emilia Emma Enzo Ernesto
    Esteban Esther Eugenia Eugenio Ezequiel Fabián Facundo Fausto Federico Felipe Fernanda Fernando Fiorella Florencia Francisco Franco
    Gabriel Gabriela Gastón Genaro Gerardo Germán Gimena Gonzalo Graciela Guadalupe Guillermo Gustavo Héctor Helena Hugo Ignacio
    Inés Ingrid Irene Isabel Isabela Isabella Iván Jacinto Jana Javier Jazmín Jeremías Jimena Joaquín Jorge José Josefina Juan Juana
    Julia Julián Juliana Julieta Julio Karen Kevin Lara Laura Lautaro Leandro León Leonardo Leonel Leticia Lía Lidia Liliana Lina
    Lisandro Lola Lorenzo Lourdes Luca Lucas Lucía Luciano Lucrecia Ludmila Luis Luisa Luna Luz Macarena Magalí Magdalena Manuel Manuela
    Marcela Marcelo Marco Marcos Margarita María Mariana Mariano Marina Mario Marta Martín Martina Mateo Matías Máximo Melina Mercedes
    Micaela Miguel Milagros Miriam Mora Natalia Nicolás Noelia Néstor Norberto Norma Octavio Olivia Omar Oriana Orlando Oscar Osvaldo
    Pablo Paloma Paola Patricia Paula Pedro Pilar Priscila Rafael Ramiro Ramón Raquel Regina Renata Ricardo Rita Rocío Rodrigo Romina
    Rosa Rosario Rubén Ruth Sabrina Salvador Samuel Sandra Santiago Santino Sara Sebastián Sergio Silvia Simón Sofía Sol Soledad
    Susana Tadeo Tatiana Teresita Teresa Thiago Tomás Trinidad Ulises Valeria Valentín Valentina Vanessa Verónica Vicente Victoria
    Víctor Violeta Virginia Walter Yamila Yanina Yolanda Zoe
    Andrew Anthony Arthur Benjamin Betty Bonnie Brenda Brian Bruce Caitlin Calvin Catherine Charlotte Cheryl Chris Christopher Claire
    Colin Connor Daisy Damian Danielle Darren Dawn Dennis Diana Dylan Edward Eleanor Elizabeth Ella Ellen Emily Eric Ethan Eva Evelyn
    Faith Finley Frances Frank Gary George Grace Hannah Harold Harry Heather Helen Henry Holly Hugh Ian Isaac Isabel Isabella Jack
    Jacob Jacqueline James Jane Janet Jason Jeffrey Jennifer Jeremy Jessica Joan Joe John Johnny Jonathan Jordan Joseph Joshua Joyce
    Judith Julie Justin Katherine Kathryn Kathleen Katie Keith Kelly Kenneth Kim Kimberly Kyle Laura Lauren Lawrence Leah Leonard
    Liam Linda Lisa Logan Louis Lucy Luke Madison Margaret Marie Mark Martha Martin Mary Mason Matthew Megan Melissa Michael Michelle
    Nathan Nicholas Nicole Noah Oliver Olivia Owen Pamela Patrick Paul Peter Philip Rachel Rebecca Richard Riley Robert Robin Ronald
    Ryan Samantha Sarah Scott Sean Seth Sharon Sheila Simon Sophia Stephanie Stephen Steven Susan Taylor Terry Thomas Timothy Tyler
    Vanessa Vera Victoria Vivian William Zachary
  `).split(/\s+/).filter(Boolean));

  const surnames = new Set(fold(`
    Acosta Aguirre Álvarez Arias Ayala Báez Benítez Blanco Cabrera Cáceres Campos Castro Chávez Correa Díaz Domínguez Duarte Escobar
    Fernández Ferreyra Flores Franco Funes García Giménez Godoy Gómez González Gutiérrez Herrera Ibarra Juárez López Luna Medina
    Méndez Miranda Molina Morales Moreno Muñoz Navarro Núñez Ojeda Ortega Ortiz Páez Paz Peralta Pereyra Pérez Ponce Quiroga Ramírez
    Ramos Rey Ríos Rivas Rodríguez Rojas Romero Ruiz Sánchez Silva Sosa Suárez Toledo Torres Vargas Vázquez Vega Velázquez Vera
    Williams Smith Johnson Brown Jones Miller Davis Wilson Anderson Thomas Jackson White Harris Martin Thompson Robinson Clark Lewis
    Walker Hall Allen Young King Wright Scott Green Baker Adams Nelson Carter Mitchell Roberts Turner Phillips Campbell Parker Evans
    Edwards Collins Stewart Morris Rogers Reed Cook Morgan Bell Murphy Bailey Cooper Richardson Cox Howard Ward Brooks Kelly Sullivan
  `).split(/\s+/).filter(Boolean));

  const stopNames = new Set(fold(`
    nombre nombres apellido apellidos dato datos correo electronico postal documento dni cuit cuil cbu cvu pasaporte telefono telefonico direccion domicilio numero
    identificacion contacto traduccion firma firmado firmada fecha lugar departamento empresa entidad cliente actividad informacion
    ciudad provincia pais servicio estacion acta registro registro civil registro nacional argentina argentina.gob caba banco argentina
    nacional general central universidad hospital fundacion gobierno ministerio secretaria municipalidad facultad organizacion
    instituto república capital federal libertador buenos aires salud trabajo educacion justicia seguridad defensa fiscal titular
    para del por con vive nacio esta es en sera tiene dijo dice presento solicita recibio indica respondio contrato articulo lunes
    martes miercoles jueves viernes sabado domingo enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre
    diciembre mister dear hello thank regards sincerely received subject form family address street service united states
    account date bank phone mobile email note notes report study article statement where from that contact company security
    the and my our your shall was will is at said wrote worked works lives visited sent uses accessed signed
  `).split(/\s+/).filter(Boolean));

  const places = new Set(fold(`
    Buenos Aires|Mar del Plata|San Juan|San Luis|Santa Fe|Santa Cruz|Santa Rosa|Mar de Ajó|San Miguel|Santo Tomé|Río Negro|Río Cuarto|
    Río Gallegos|Entre Ríos|La Plata|La Pampa|Tierra del Fuego|Los Ángeles|Nueva York|New York|New Jersey|New Mexico|Los Angeles|
    San Francisco|San Diego|San Antonio|Las Vegas|Hong Kong|North Carolina|South Carolina|South Dakota|North Dakota|United Kingdom|
    Estados Unidos|América Latina|Monte Grande|Punta del Este|Villa María|Córdoba Capital
  `).split("|").map(phrase => phrase.trim()));

  const lineField = new RegExp(`(?:^|[;|\\t]|,${S})(?:${S})${CONTACT_FIELD}${S}[:=]`, "gimu");

  function trimField(value) {
    lineField.lastIndex = 0;
    const next = lineField.exec(value);
    return (next ? value.slice(0, next.index) : value).replace(/[\s,.;]+$/u, "");
  }

  function digits(value) {
    return value.replace(/\D/g, "");
  }

  function validTax(value) {
    const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
    const numbers = digits(value);
    const sum = weights.reduce((total, weight, index) => total + Number(numbers[index]) * weight, 0);
    return (11 - sum % 11) % 11 === Number(numbers[10]);
  }

  function validCard(value) {
    const numbers = digits(value);
    if (numbers.length < 13 || numbers.length > 19 || /^(\d)\1+$/u.test(numbers)) return false;
    let sum = 0;
    for (let i = numbers.length - 1; i >= 0; i--) {
      const number = Number(numbers[i]);
      const scaled = (numbers.length - 1 - i) % 2 ? number * 2 : number;
      sum += scaled > 9 ? scaled - 9 : scaled;
    }
    return sum % 10 === 0;
  }

  const postalPlaces = String.raw`(?:CABA|C\.A\.B\.A\.?|Capital[ \t]+Federal|Buenos[ \t]+Aires|C[oó]rdoba|Rosario|Mendoza|La[ \t]+Plata|Santa[ \t]+Fe|Mar[ \t]+del[ \t]+Plata|Argentina)`;
  const extraPlace = `(?:${S},${S}${postalPlaces}${END}){0,3}`;
  const localPhrase = `(?:(?:[Ll]a|[Ee]l|[Ll]os|[Ll]as)${W})?${PROPER}(?:${W}(?:(?:de|del|la|las|los|of)${W}){0,3}${PROPER}){0,4}`;
  const comma = `${S},${S}(?:\\r?\\n${S})?`;
  const localPrefix = String.raw`(?:[Cc]iudad(?:[ \t]+[Aa]ut[oó]noma)?|[Pp]rovincia|[Pp]artido|[Ll]ocalidad|[Mm]unicipio|[Bb]arrio|[Cc]ity|[Cc]ounty|[Ss]tate|[Pp]rovince)`;
  const localDescription = new RegExp(`^${comma}${localPrefix}(?:${W}(?:de|del|of))?${SOFT}${localPhrase}`, 'u');
  const genericLocal = new RegExp(`^${comma}(${localPhrase})(?=${S}(?:[,.;()|]|\\r?\\n|$))`, 'u');
  const softLocalTail = new RegExp(`^${S}\\r?\\n${S}${PROPER}(?=${S}(?:[.;|]|\\r?\\n|$))`, 'u');
  const unitExtra = new RegExp(`^(?:${comma}|${W})(?:piso|depto\\.?|dpto\\.?|departamento|apartamento|apto\\.?|apt\\.?|suite|unidad|uf|oficina|torre|lote|manzana|casa|bloque|sector|local|m[oó]dulo|edificio|planta|pabell[oó]n|puerta|escalera|timbre|cuerpo|block|building|floor|unit|house|lot)${W}[a-z\\d][a-z\\d°º-]{0,5}(?:${W}[a-z](?=${S}(?:[,.;|]|\\r?\\n|$)))?${END}`, 'iu');
  const unitExtraLetter = new RegExp(`^${W}[a-z](?=${S}(?:[,.;|]|\\r?\\n|$))`, 'iu');
  const postCode = new RegExp(`^(?:${comma}|${W})\\(?(?:(?:c\\.?p\\.?a?\\.?|c[oó]digo${W}postal|postal${W}code|zip)${S}[:.]?${S})(?:[a-z]?\\d{4,5}[a-z]{0,3}(?:-\\d{4})?)\\)?${END}`, 'iu');
  const knownLocal = new RegExp(`^${comma}${postalPlaces}${END}`, 'iu');
  const marker = /\[\[PX_[A-F0-9]{16}_\d+\]\]|~[A-Z]{2}[1-9]\d*~|\[(?:ACCESO|DATO|PERSONA|DNI|CORREO|CUIL\s*\/\s*CUIT|TEL[ÉE]FONO|DIRECCI[ÓO]N|PASAPORTE|BANCO|NACIMIENTO|ID|EXPEDIENTE)\s+[A-Z]{2}[1-9]\d*\]/giu;

  function extendAddress(source, start, end) {
    let locality = false, wrapped = false;
    for (let n = 0; n < 8; n++) {
      const rest = source.slice(end, end + 190);
      const initial = source.slice(start, end);
      const unit = unitExtra.exec(rest) || (/\b(?:piso|depto\.?|dpto\.?|unidad|floor|suite|apt\.?)\s+\d{1,3}$/iu.test(initial) &&
        unitExtraLetter.exec(rest));
      const postcode = postCode.exec(rest);
      const explicit = localDescription.exec(rest);
      const place = genericLocal.exec(rest);
      const known = knownLocal.exec(rest);
      const usablePlace = place && (!stopNames.has(fold(place[1].split(/\s/u)[0])) || /^(?:[Ll]a|[Ee]l|[Ll]os|[Ll]as)\s/u.test(place[1]));
      const continuation = locality && !wrapped && softLocalTail.exec(rest);
      const next = unit || postcode || explicit || usablePlace && place || known || continuation;
      if (!next || !next[0] || marker.test(next[0])) {
        marker.lastIndex = 0;
        break;
      }
      marker.lastIndex = 0;
      locality = Boolean(explicit || usablePlace || known);
      wrapped ||= Boolean(continuation);
      end += next[0].length;
    }
    return end;
  }

  const accessLabel = /(?<![\p{L}\p{N}_-])["']?((?:(?:db|database|mysql|postgres(?:ql)?|redis|admin|smtp|user)[_ -])?(?:contrase[ñn]a|password|passwd|pwd|clave[ \t]+de[ \t]+acceso)|(?:(?:x|github|stripe|aws|azure|gcp|gitlab|slack)[_ -])?api[ _-]?key|(?:access|auth|refresh|client|session)[ _-]?token|client[ _-]?secret|(?:aws[ _-]+)?secret[ _-]?(?:access[ _-]?)?key|pin|cvv|cvc|connection[ _-]?string|cadena[ \t]+de[ \t]+conexi[oó]n|database[ _-]?url)["']?[ \t\u00a0]*[:=][ \t\u00a0]*/giu;
  const tokenValue = /^[\p{L}\p{N}][\p{L}\p{N}_.~+/=:%-]{5,2047}/u;
  const authHeader = /(?<![\p{L}\p{N}_-])["']?(?:authorization|proxy-authorization)["']?[ \t]*[:=][ \t]*["']?(Bearer|Basic)[ \t]+([A-Za-z0-9~._+/=-]{8,4096})(?![A-Za-z0-9~._+/=-])/giu;
  const jwtValue = /(?<![\w-])eyJ[A-Za-z0-9_-]{5,4096}\.[A-Za-z0-9_-]{2,16384}\.[A-Za-z0-9_-]{0,4096}(?![\w.-])/gu;
  const tokenShape = /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{30,80}|github_pat_[A-Za-z0-9_]{40,160}|glpat-[A-Za-z0-9_-]{16,120}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,160}|sk-proj-[A-Za-z0-9_-]{20,240}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,160})(?![\w-])/gu;
  const credentialDsn = /(?<![\w+.-])(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|mssql|amqps?|ftp|https?):\/\/[^\s<>\u00ab\u00bb"'‘’“”|]{7,4096}/giu;
  const pemBegin = /-----BEGIN ((?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY)-----/gu;
  const quoteEnd = new Map([['"','"'],["'","'"],['“','”'],['‘','’'],['«','»'],['`','`']]);
  const advisory = /^(?:(?:never|avoid|please|use|using|update|do not|don't|must|should|is required|is stored|is disabled|will be|will expire|this is|such as|at least|no compartas|no publiques|usa|us[aá]|use|us[aá] una|utiliz[aáe]|evit[aáe]|nunca|debe|deber[ií]a|se guarda|se requiere|se genera|ser[aá]|tiene que|por ejemplo)\b)/iu;
  const sourceExpression = /^(?:(?:process|import\.meta)\.env\b|(?:os\.(?:getenv|environ)|getenv|env)\b|\$\{|\{\{|%[A-Z_][A-Z0-9_]*%|\[[\p{L} /]+\s+[A-Z]{2}\d+\]|<[^>]+>)/iu;

  function itsSecret(value) {
    const content = value.trim();
    return content.length >= 2 && !sourceExpression.test(content) &&
      !/^(?:null|nil|undefined|none|empty|n\/?a|unknown|redact(?:ed)?|hidden|ocult[oa]|omitid[oa]|sin dato|no asignad[oa]|example|placeholder|masked|(?:(?:your|my|insert|replace|enter|set)[ _-])+(?:(?:api|access|auth|client|secret|db)[ _-])*(?:key|password|token|here|secret|me)|[x*•.-]{3,})[.;]?$/iu.test(content) &&
      !/(?:_EXAMPLE|EXAMPLE[A-Z0-9_]*)$/u.test(content);
  }

  function credentialField(value,label) {
    if (typeof value!=='string') return false;
    const key=fold(String(label||'')).replace(/[ _-]/gu,'');
    const content=value.trim();
    if (!itsSecret(content)||advisory.test(content)) return false;
    if (/^(?:connectionstring|cadenadeconexion|databaseurl)$/u.test(key)) {
      return /(?:password|passwd|pwd)\s*=/iu.test(content) || /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu.test(content);
    }
    if (/^(?:pin|cvv|cvc)$/u.test(key)) return /^\d{3,7}$/u.test(content);
    if (/^(?:authorization|autorizacion)$/u.test(key)) {
      const match=/^(?:bearer|basic)[ \t]+(.+)$/iu.exec(content);
      return !!match && itsSecret(match[1]);
    }
    return /^(?:(?:(?:db|database|admin|user|mysql|postgres|postgresql|redis|smtp))?(?:password|passwd|pwd|contrasena|clavedeacceso)|(?:x|aws|github|stripe|gitlab|azure|gcp|slack)?(?:apikey|secretkey|secretaccesskey)|(?:access|auth|bearer|refresh|client|session)?token|clientsecret|privatekey|claveprivada)$/u.test(key);
  }

  function findCredentialRanges(text, add) {
    for (const match of text.matchAll(accessLabel)) {
      const start = match.index + match[0].length;
      const label = fold(match[1]).replace(/[ _-]/g,'');
      let end = start, from = start;
      const quote = quoteEnd.get(text[start]);
      const password = /(?:contrasena|password|passwd|pwd|claveacceso|clavedeacceso)$/u.test(label);
      const connection = /^(?:connectionstring|cadenadeconexion|databaseurl)$/u.test(label);
      const numeric = /^(?:pin|cvv|cvc)$/u.test(label);
      if (quote) {
        from++;
        let depth = 1;
        for (end = from; end < Math.min(text.length,from+16384); end++) {
          if (text[end] === '\n' || text[end] === '\r') break;
          if (text[end] === '\\') {end++;continue;}
          if (text[start] !== quote && text[end] === text[start]) depth++;
          else if (text[end] === quote && --depth === 0) break;
        }
        if (depth !== 0) continue;
      } else if (password || connection) {
        const line = /^[^\r\n]{1,16384}/u.exec(text.slice(start,start+16384))?.[0] || '';
        const cut = password ? line.search(/[;,|](?=[ \t]*["']?[\p{L}][\p{L}\p{N} _-]{0,24}["']?[ \t]*[:=])/u) : -1;
        end = start+(cut>=0?line.slice(0,cut):line).replace(/[ \t]+$/u,'').replace(/;$/u,'').length;
      } else if (numeric) {
        end = start+(/^\d{3,7}(?!\d)/u.exec(text.slice(start,start+8))?.[0].length || 0);
      } else {
        end = start+(tokenValue.exec(text.slice(start,start+2048))?.[0].length || 0);
      }
      const value = text.slice(from,end);
      if (!itsSecret(value) || advisory.test(value)) continue;
      if (connection && (!/(?:password|passwd|pwd)\s*=/iu.test(value) && !/^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu.test(value))) continue;
      add(from,end,'credential',126);
    }
    for (const match of text.matchAll(authHeader)) {
      if (!itsSecret(match[2]) || (match[1].toLowerCase() === 'basic' && !/^[A-Za-z0-9+/]+={0,2}$/u.test(match[2]))) continue;
      add(match.index+match[0].length-match[2].length,match.index+match[0].length,'credential',129);
    }
    for (const match of text.matchAll(jwtValue)) {
      try {
        const header = JSON.parse(atob(match[0].split('.')[0].replace(/-/g,'+').replace(/_/g,'/')));
        if (typeof header?.alg === 'string' && /^[a-z\d_-]{2,24}$/iu.test(header.alg)) add(match.index,match.index+match[0].length,'credential',132);
      } catch {}
    }
    for (const match of text.matchAll(tokenShape)) {
      if (itsSecret(match[0])) add(match.index,match.index+match[0].length,'credential',125);
    }
    for (const match of text.matchAll(credentialDsn)) {
      const uri = match[0].replace(/[.,;)\]]+$/u,'');
      if (/^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@[^\s/]+/iu.test(uri) &&
          itsSecret(uri.slice(uri.indexOf(':',uri.indexOf('://')+3)+1,uri.indexOf('@')))) {
        add(match.index,match.index+uri.length,'credential',131);
      }
    }
    for (const match of text.matchAll(pemBegin)) {
      const from = match.index+match[0].length;
      const boundary = '-----END '+match[1]+'-----';
      const tail = text.slice(from,from+65536);
      const close = tail.indexOf(boundary);
      const raw = close >= 0 ? tail.slice(0,close) : /^(?:[ \t]*\r?\n[A-Za-z0-9+/=]{12,120}){1,1024}/u.exec(tail)?.[0] || '';
      const bytes = raw.replace(/\\(?:r\\n|n)|[\s]/gu,'');
      if (bytes.length >= 64 && /^[A-Za-z0-9+/]+={0,2}$/u.test(bytes) && /[a-z]/u.test(bytes) && /[A-Z]/u.test(bytes)) {
        add(match.index,from+(close>=0?close+boundary.length:raw.length),'credential',136);
      }
    }
  }

  function detect(text) {
    if (typeof text !== "string" || !text) return [];
    const candidates = [];
    function add(start, end, type, priority) {
      if (type === "address") end = extendAddress(text, start, end);
      if (end > start) candidates.push({ start, end, type, priority });
    }
    function scan(pattern, type, priority, { capture = false, check, trim, flags = "gimu" } = {}) {
      for (const match of text.matchAll(new RegExp(pattern, flags))) {
        const raw = capture ? match[1] : match[0];
        const value = trim ? trim(raw) : raw;
        const start = match.index + (capture ? match[0].length - raw.length : 0);
        if (value && (!check || check(value, start))) add(start, start + value.length, type, priority);
      }
    }
    function field(prefix, pattern, type, priority, options = {}) {
      scan(`${START}(?:${prefix})${END}${FIELD_SEP}${NUMBER_MARK}(${pattern})${END}`, type, priority,
        { ...options, capture: true });
    }

    const emailLocal = String.raw`\p{L}\p{N}!#$%&'*+/=?^_` + "`" + String.raw`{|}~’.-`;
    scan(`(?<![${emailLocal}])[${emailLocal}]{1,128}@[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,62}\\.)+[\\p{L}]{2,63}(?![\\p{L}\\p{N}_-])`, "email", 120);

    const dni = `(?:\\d{1,2}\\.\\d{3}\\.\\d{3}|\\d{1,2}${W}\\d{3}${W}\\d{3}|\\d{6,8})`;
    field(String.raw`D\.?N\.?I\.?|documento(?:[ \t]+nacional[ \t]+de[ \t]+identidad|[ \t]+de[ \t]+identidad)?|identity[ \t]+(?:number|card)|national[ \t]+id`, dni, "dni", 110);
    scan(String.raw`(?<![\p{L}\p{N}.,$€£])[1-9]\d?\.\d{3}\.\d{3}(?![\p{L}\p{N}]|[.,]\d)`, "dni", 89, {
      check: (_, start) => !/(?:[$€£]|\b(?:ARS|USD|EUR))[ \t\u00a0]*$/iu.test(text.slice(Math.max(0, start - 12), start))
    });

    const tax = `(?:\\d{2}${SEP}?\\d{8}${SEP}?\\d|\\d{2}${SEP}\\d{1,2}\\.\\d{3}\\.\\d{3}${SEP}\\d)`;
    field(String.raw`CUIT(?:[ \t]*/[ \t]*CUIL)?|CUIL(?:[ \t]*/[ \t]*CUIT)?|tax[ \t]+id|CDI`, tax, "tax", 114);
    scan(`${START}(?:2[0347]|3[034])${DASH}\\d{7,8}${DASH}\\d${END}`, "tax", 109);
    scan(`${START}(?:2[0347]|3[034])\\d{9}${END}`, "tax", 91, { check: validTax });

    const code = String.raw`(?=[A-Z0-9.-]{3,24}(?![A-Z0-9.-]))[A-Z0-9]+(?:[.-][A-Z0-9]+)*`;
    field(String.raw`pasaporte|passport(?:[ \t]+(?:number|no\.?))?`, code, "passport", 111, {
      check: value => /\d/u.test(value)
    });
    field(String.raw`SSN|social[ \t]+security[ \t]+(?:number|no\.?)|n[uú]mero[ \t]+de[ \t]+seguridad[ \t]+social|legajo(?:[ \t]+interno)?|employee[ \t]+id|staff[ \t]+(?:id|number|record)|internal[ \t]+(?:employee[ \t]+)?(?:id|file)|licencia[ \t]+de[ \t]+conducir|matr[ií]cula[ \t]+profesional`,
      String.raw`[A-Z0-9][A-Z0-9-]{2,23}`, "id", 106, { check: value => /\d/u.test(value) });
    field(String.raw`expediente(?:[ \t]+(?:administrativo|judicial))?|(?:identificador|n[uú]mero)[ \t]+(?:de|del)[ \t]+(?:caso|expediente)|case[ \t]+(?:id|reference|number|no\.?)|docket[ \t]+(?:id|number|no\.?)`,
      String.raw`[A-Z0-9]+(?:[./_-][A-Z0-9]+){0,6}`, "case", 111, {
      check: value => value.length >= 3 && value.length <= 48 && /\d/u.test(value)
    });
    scan(`${START}\\d{3}${DASH}\\d{2}${DASH}\\d{4}${END}`, "id", 102);
    field(String.raw`CBU|CVU`, `\\d{8}${SEP}?\\d{14}`, "bank", 111);
    scan(`${START}\\d{22}${END}`, "bank", 107);
    const alias = String.raw`[\p{L}\d](?:[\p{L}\d]|[.-](?=[\p{L}\d])){4,24}`;
    field(`alias(?:${W}(?:CBU|CVU|bancario|de${W}cuenta))|bank${W}alias`, alias, "bank", 104);
    scan(`${START}(?:CBU|CVU)${S}/${S}alias${S}\\)?${S}[:=]${SOFT}(?:\\d{8}${SEP}?\\d{14}|\\[\\[PX_[A-F0-9]{16}_\\d+\\]\\]|~[A-Z]{2}[1-9]\\d*~)${S}/${SOFT}(${alias})${END}`, "bank", 110,
      {capture: true});
    field(String.raw`(?:n[uú]mero[ \t]+de[ \t]+)?tarjeta(?:[ \t]+de[ \t]+(?:cr[eé]dito|d[eé]bito))?|card[ \t]+number`,
      `(?:\\d${SEP}?){12,18}\\d`, "bank", 110);
    const cardTerm = `tarjeta(?:${W}(?:de${W})?(?:cr[eé]dito|d[eé]bito|prepaga))?|(?:(?:credit|debit|prepaid)${W})?card`;
    const cardTail = `(?:(?:terminad[ao]|termina|finalizad[ao]|acabad[ao])${W}(?:en|con)|(?:ending|ends|ended)${W}(?:in|with))(?:${S}[:=])?`;
    const lastDigits = `(?:[xX*•●]${S}){0,8}(\\d{4})(?!\\d)`;
    const lastFourCue = `(?:(?:[uú]ltimos${W}(?:cuatro|4)${W}d[ií]gitos|last${W}(?:four|4)${W}digits)${W}(?:de(?:${W}la)?|of(?:${W}the)?)${W}(?:${cardTerm})(?:${W}(?:son|are))?|(?:${cardTerm})${W}${cardTail})`;
    scan(`${START}${lastFourCue}${S}(?:[:=]${S})?${SOFT}${lastDigits}${END}`, "bank", 109, {capture:true});
    scan(`${START}\\d{4}${SEP}\\d{4,6}${SEP}\\d{4,5}(?:${SEP}\\d{4})?${END}`, "bank", 100, { check: validCard });
    field(String.raw`IBAN`, `[a-z]{2}\\d{2}(?:${S}[a-z\\d]{4}){2,7}(?:${S}[a-z\\d]{1,3})?`, "bank", 108);
    findCredentialRanges(text,add);

    const month = String.raw`(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
    const numericDate = String.raw`(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}[/.-]\d{1,2}[/.-]\d{1,2})`;
    field(`fecha${W}de${W}nacimiento|nac(?:i[oó]|id[oa])(?:${W}el)?|birth${W}date|date${W}of${W}birth|born(?:${W}on)?|d\\.?o\\.?b\\.?`,
      `(?:${numericDate}|\\d{1,2}${W}(?:de${W})?${month}${W}(?:de${W})?\\d{4}|${month}${W}\\d{1,2},?${W}\\d{4})`, "birth", 112);

    const extension = `(?:${S}(?:ext(?:ensi[oó]n|ension)?\\.?|int(?:erno)?\\.?|anexo|x)${S}[:.]?${S}\\d{1,6})?`;
    const phoneCheck = (value, start) => {
      const primary = value.split(/(?:ext|int|anexo|x)/iu)[0];
      const number = digits(primary);
      const isCode = !/^\+/u.test(primary) &&
        /[\p{L}\p{N}][-_]$/u.test(text.slice(Math.max(0, start - 2), start)) &&
        /^[-_][\p{L}\p{N}]/u.test(text.slice(start + value.length, start + value.length + 2));
      return !isCode && number.length >= 7 && number.length <= 15 && !/^\d{4}-\d{1,2}-\d{1,2}$/u.test(primary.trim())
        && !/^\d{1,2}\.\d{3}\.\d{3}$/u.test(primary.trim());
    };
    const phoneGeneric = `(?:\\+|00)?(?:\\d{1,4}${SEP}?)?\\(?\\d{1,4}\\)?(?:${SEP}?\\d{1,5}){1,4}${extension}`;
    field(String.raw`tel[eé]fono(?:[ \t]+(?:fijo|m[oó]vil|celular))?|tel\.?|celular|cel\.?|m[oó]vil|whats[ \t]*app|phone(?:[ \t]+number)?|telephone|mobile|fax`,
      phoneGeneric, "phone", 112, { check: phoneCheck });
    const argentina = `(?:(?:\\+|00)54${SEP}?(?:9${SEP}?)?|0)?(?:\\(0?(?:11|[23]\\d{2,3})\\)|(?:11|[23]\\d{2,3}))${SEP}?(?:15${SEP}?)?\\d{2,4}${SEP}\\d{4}${extension}`;
    const northAmerica = `(?:(?:\\+|00)1${SEP}?)?(?:\\([2-9]\\d{2}\\)|[2-9]\\d{2})${SEP}?[2-9]\\d{2}${SEP}\\d{4}${extension}`;
    const international = `(?:\\+|00)[1-9]\\d{0,2}(?:${SEP}?(?:\\(\\d{1,4}\\)|\\d{1,5})){2,5}${extension}`;
    scan(`${START}(?:\\+|00)54${SEP}?(?:9${SEP}?)?\\(?0?(?:11|[23]\\d{2,3})\\)?${S}\\r?\\n${S}\\d{2,4}${SEP}\\d{4}${extension}${END}`, "phone", 113, { check: phoneCheck });
    scan(`${START}(?:${argentina}|${northAmerica})${END}`, "phone", 101, { check: phoneCheck });
    scan(`${START}${international}${END}`, "phone", 98, { check: phoneCheck });
    scan(`${START}(?:(?:11|[23]\\d{2,3})\\d{6,8}|0(?:800|810)${SEP}?\\d{3}${SEP}?\\d{4})${END}`, "phone", 82, {
      check: (value, start) => [10, 11].includes(digits(value).length) &&
        !/[.,\d]$/u.test(text.slice(Math.max(0, start - 1), start)) &&
        !/^[.,]\d/u.test(text.slice(start + value.length, start + value.length + 2))
    });
    scan(`${START}(?:15${SEP}?)?\\d{4}[- ]\\d{4}${extension}${END}`, "phone", 80, { check: phoneCheck });

    scan(`${START}(?:${FIELD_ADDRESS})${S}[:=]${S}([^\\r\\n;|\\t]{3,160})`, "address", 104, {
      capture: true, trim: trimField, check: (value, start) => /\p{L}/u.test(value) &&
        !/^(?:\[\[PX_|~[A-Z]{2}[1-9]\d*~)/u.test(value) && !/\b(?:e-?mail|ip|web)[ \t]+address[ \t]*[:=][ \t]*$/iu.test(text.slice(Math.max(0, start - 28), start))
    });
    const addrWord = `(?:${WORD}[°º]?|\\d{1,2})`;
    const markedAddress = `${STREET}${W}(?:${addrWord}${W}){0,5}${addrWord}${SOFT}(?:n(?:ro)?\\.?${S}[°º]?${S}|#${S})?\\d{1,6}(?:${S}(?:bis|ter|[a-z](?![\\p{L}\\p{N}]))(?=${S}(?:[,.;|]|$)))?${ADDRESS_TAIL}${extraPlace}`;
    const route = `(?:ruta(?:${W}(?:nacional|provincial))?|RN|RP|camino(?:${W}(?:rural|provincial))?)${W}(?:N(?:ro)?\\.?[°º]?${S})?\\d{1,5}${S},?${S}(?:km\\.?|kil[oó]metro)${S}\\d{1,5}(?:[.,]\\d{1,3})?`;
    scan(`${START}${route}${END}`, "address", 112);
    scan(`${START}${markedAddress}${END}`, "address", 108);
    const usAddress = `\\d{1,6}${W}(?:${WORD}${W}){1,6}${STREET_EN}${ADDRESS_TAIL}${extraPlace}`;
    scan(`${START}${usAddress}${END}`, "address", 105);
    const propAddress = `(?:${PROPER}|\\d{1,2})(?:${W}(?:(?:${CONNECTOR})${W}){0,2}${PROPER}){0,4}${W}#?${S}\\d{1,6}`;
    scan(`${START}(?:(?:vive|vivo|reside|resido|domiciliad[oa])${W}en|domicilio${W}en|situad[oa]${W}en|located${W}at|lives?${W}at|at${W}the${W}address)${W}(${propAddress}${ADDRESS_TAIL}${extraPlace})${END}`, "address", 103, { capture: true, flags: "gmu" });
    scan(`^${S}(${propAddress}${ADDRESS_TAIL}${extraPlace})(?=${S}[,.]?${S}$)`, "address", 85, {
      capture: true, flags: "gmu", check: value => !stopNames.has(fold(value.split(/\s/u)[0]))
    });

    function trimName(value) {
      const textValue = trimField(value);
      const parts = textValue.split(/[ \t\u00a0\u202f]+/u);
      const hasUpper = /\p{Lu}/u.test(parts[0]);
      let keep = 0;
      for (const part of parts) {
        const key = fold(part.replace(/[.,]$/u, ""));
        if (keep && stopNames.has(key) && !firstNames.has(key)) break;
        if (hasUpper && keep && /^\p{Ll}/u.test(part) && !new RegExp(`^${CONNECTOR}$`, "u").test(part)) break;
        keep += 1;
      }
      while (keep > 1 && new RegExp(`^${CONNECTOR}$`, "iu").test(parts[keep - 1])) keep -= 1;
      const last = parts[keep - 1];
      if (!last) return "";
      const prefix = new RegExp(`^(?:${WORD}\\.?[, ]?${S}){${keep - 1}}`, "u").exec(textValue)?.[0] || "";
      const result = textValue.slice(0, prefix.length + last.length);
      return result.replace(last.length > 2 ? /[.,]$/u : /,$/u, "");
    }
    scan(`${START}(?:${FIELD_NAME})${S}[:=]${S}(${WORD}\\.?(?:(?:${W}|,${S})${WORD}\\.?){0,6})`, "name", 106, {
      capture: true, trim: trimName
    });
    scan(`${START}(?:sr(?:a|ta)?\\.?|dr(?:a)?\\.?|prof\\.?|lic\\.?|ing\\.?|mr\\.?|mrs\\.?|ms\\.?|miss|professor|me${W}llamo|mi${W}nombre${W}es|su${W}nombre${W}es|my${W}name${W}is|named)${W}(${WORD}\\.?(?:${W}${WORD}\\.?){0,6})`, "name", 99, {
      capture: true, trim: trimName,
      check: value => !stopNames.has(fold(value)) && !places.has(fold(value))
    });

    const titlePerson = `${NAME_PART}(?:${SOFT}(?:(?:${CONNECTOR})${SOFT}){0,3}${NAME_PART}){1,5}`;
    const docSuffix = String.raw`(?:[Dd]\.?[Nn]\.?[Ii]\.?|[Dd]ocumento|[Cc][Uu][Ii][LlTt]|[Pp]asaporte|[Pp]assport|[Nn]ational[ \t]+[Ii][Dd])`;
    const personContext = value => !value.includes('\n\n') && !stopNames.has(fold(value.split(/\s/u)[0])) && !places.has(fold(value));
    scan(`${START}(${titlePerson})(?=${S}(?:\\(${S}${docSuffix}${END}|,${S}(?:titular|portador[a]?|holder)${W}(?:del?|of(?:${W}the)?)${SOFT}${docSuffix}${END}))`,
      "name", 107, { capture: true, flags: "gmu", check: personContext });
    const tabularDivider = `${S}(?:[|;]${S}|${W})`;
    scan(`^${S}(?:\\d{1,2}\\.\\d{3}\\.\\d{3}|\\d{7,8})${tabularDivider}(${titlePerson})(?=${tabularDivider}(?:\\+\\d|00\\d|\\(\\d|\\d{2,4}[- ]\\d|\\d{10}${END}))`,
      "name", 108, { capture: true, flags: "gmu", check: personContext });

    const repeating = new Set();
    const properName = new RegExp(`${START}${NAME_PART}(?:${W}${NAME_NEXT}){1,5}${END}`, "gu");
    for (const match of text.matchAll(properName)) {
      const words = [...match[0].matchAll(/[^\s]+/gu)];
      const normalized = words.map(word => fold(word[0]).replace(/\.$/u, ""));
      let i = 0;
      while (i < words.length - 1) {
        const first = normalized[i];
        const second = normalized[i + 1];
        const pair = `${first} ${second}`;
        const likelyStart = firstNames.has(first) || (surnames.has(second) && !stopNames.has(first)) ||
          (/^\p{Lu}\.$/u.test(words[i][0]) && surnames.has(second));
        if (!likelyStart || places.has(pair)) {
          i += 1;
          continue;
        }
        let j = i + 1;
        let last = i;
        while (j < words.length && j <= i + 5) {
          const next = normalized[j];
          if (new RegExp(`^${CONNECTOR}$`, "u").test(words[j][0])) {
            j += 1;
            continue;
          }
          if (stopNames.has(next) && (!firstNames.has(next) || j === i + 1) && !surnames.has(next)) break;
          const phrase = normalized.slice(i, j + 1).join(" ");
          if (places.has(phrase) || places.has(normalized.slice(Math.max(i, j - 2), j + 1).join(" "))) break;
          last = j;
          j += 1;
        }
        if (last > i) {
          const start = match.index + words[i].index;
          const end = match.index + words[last].index + words[last][0].length;
          add(start, end, "name", 76);
          for (const index of new Set([i, last])) {
            const key = normalized[index];
            if (key.length >= 3 && !stopNames.has(key) && !/^(?:san|santa|villa|barrio|ciudad|puerto|mar)$/u.test(key)) repeating.add(words[index][0]);
          }
        }
        i = Math.max(i + 1, last + 1);
      }
    }

    for (const match of text.matchAll(new RegExp(`${START}${PROPER}${END}`, "gu"))) {
      if (repeating.has(match[0])) add(match.index, match.index + match[0].length, "name", 63);
    }

    candidates.sort((a, b) => b.priority - a.priority || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
    const occupied = new Uint8Array(text.length);
    for (const match of text.matchAll(marker)) occupied.fill(1, match.index, match.index + match[0].length);
    const selected = [];
    for (const { start, end, type } of candidates) {
      if (occupied.subarray(start, end).includes(1)) continue;
      occupied.fill(1, start, end);
      selected.push({ start, end, type });
    }
    return selected.sort((a, b) => a.start - b.start);
  }

  globalThis.PiiDetection = Object.freeze({detect,labels,credentialField});
}());
