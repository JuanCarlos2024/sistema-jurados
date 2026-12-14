// ═════════════════════════════════════════════════════════════════════════
// Calendario deportivo por temporada — Reporte Fin de Semana.
//
// Configuración CENTRALIZADA (única fuente) de:
//   · el último fin de semana de la temporada REGULAR (fecha deportiva; es
//     distinta de temporadas.fecha_fin, que es la fecha ADMINISTRATIVA de
//     término registrada en el sistema y no se usa para este conteo);
//   · los Clasificatorios y el Campeonato Nacional (fechas, sedes y edición).
//
// Para una temporada nueva basta con agregar su entrada aquí. Si una
// temporada no tiene entrada, el reporte informa "Calendario pendiente de
// confirmación" / "Fin de temporada regular no configurado" (nunca inventa
// fechas).
//
// Fechas en formato ISO (YYYY-MM-DD), interpretadas en America/Santiago.
// ═════════════════════════════════════════════════════════════════════════

const CALENDARIO_TEMPORADAS = Object.freeze({
    '2026-2027': Object.freeze({
        // Último fin de semana de la temporada regular (inclusive).
        ultimoFinDeSemanaRegular: Object.freeze({ sabado: '2027-02-20', domingo: '2027-02-21' }),
        competenciasNacionales: Object.freeze({
            anio: 2027,
            edicionNacional: 78,
            competencias: Object.freeze([
                Object.freeze({ competencia: 'Clasificatorio Zona Sur',    desde: '2027-03-03', hasta: '2027-03-07', sede: 'Medialuna SOFO, Temuco' }),
                Object.freeze({ competencia: 'Clasificatorio Zona Centro', desde: '2027-03-10', hasta: '2027-03-14', sede: 'Medialuna de San Carlos' }),
                Object.freeze({ competencia: 'Clasificatorio Zona Norte',  desde: '2027-03-17', hasta: '2027-03-21', sede: 'Medialuna Valle Hermoso, Paine' }),
                Object.freeze({ competencia: '78.º Campeonato Nacional de Rodeo', desde: '2027-03-31', hasta: '2027-04-04', sede: 'Medialuna Monumental Gonzalo Vial Vial, Rancagua', esNacional: true })
            ])
        })
    })
});

function calendarioDeTemporada(nombreTemporada, calendario = CALENDARIO_TEMPORADAS) {
    return (nombreTemporada && calendario[nombreTemporada]) || null;
}

// '2026-2027' → 2027 (año en que se disputan Clasificatorios y Nacional).
function anioCompetenciasNacionales(nombreTemporada, calendario = CALENDARIO_TEMPORADAS) {
    const cfg = calendarioDeTemporada(nombreTemporada, calendario);
    if (cfg && cfg.competenciasNacionales && cfg.competenciasNacionales.anio) return cfg.competenciasNacionales.anio;
    const m = /^(\d{4})-(\d{4})$/.exec(String(nombreTemporada || '').trim());
    return m ? Number(m[2]) : null;
}

module.exports = { CALENDARIO_TEMPORADAS, calendarioDeTemporada, anioCompetenciasNacionales };
