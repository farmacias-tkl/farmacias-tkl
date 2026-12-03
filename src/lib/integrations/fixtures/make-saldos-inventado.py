"""Genera saldos-inventado.xlsx, el Excel de prueba de excel-parser.test.ts.

TODO INVENTADO: sucursales, bancos e importes no existen.

Escribe el .xlsx a mano, con zipfile y XML, sin ninguna libreria de Excel. Asi la prueba no
depende de la misma libreria que lee el archivo. Mismo formato que la planilla real de saldos:
titulo y fecha en la fila 1, encabezado con "SALDO" en la columna C, y una segunda hoja que
no se lee.

    python src/lib/integrations/fixtures/make-saldos-inventado.py
"""
import zipfile
from pathlib import Path

OUT = Path(__file__).with_name("saldos-inventado.xlsx")

STRINGS = [
    "SALDOS BANCARIOS (INVENTADO)",   # 0
    "SUCURSAL", "BANCO", "SALDO", "CHEQUES", "SALDO ANTERIOR",  # 1-5
    "Sucursal Inventada A", "Banco Ficticio Uno",  # 6-7
    "  sucursal   inventada b ", "banco ficticio dos",  # 8-9
    "Banco Ficticio Suelto",  # 10
    "Sucursal Inventada C", "Banco Ficticio Tres",  # 11-12
    "Sucursal Inventada D", "3200,40",  # 13-14
    "OTRA HOJA", "Sucursal Que No Se Lee",  # 15-16
]


def s(ref, idx):
    return f'<c r="{ref}" t="s"><v>{idx}</v></c>'


def n(ref, value, style=None):
    st = f' s="{style}"' if style is not None else ""
    return f'<c r="{ref}"{st}><v>{value}</v></c>'


def row(num, cells):
    return f'<row r="{num}">{"".join(cells)}</row>'


SHEET1 = [
    row(1, [s("A1", 0), n("B1", 46357, style=1)]),          # titulo y fecha
    row(3, [s("A3", 1), s("B3", 2), s("C3", 3), s("D3", 4), s("E3", 5)]),
    row(4, [s("A4", 6), s("B4", 7), n("C4", 1500000.5), n("D4", 20000), n("E4", 1400000)]),
    row(5, [s("A5", 8), s("B5", 9), n("C5", -2500.75), n("E5", 0)]),
    # fila 6 vacia
    row(7, [s("B7", 10), n("C7", 999)]),                    # sin sucursal: se saltea
    row(8, [s("A8", 11), s("B8", 12), n("D8", 5), n("E8", 5)]),  # sin saldo: aviso
    row(9, [s("A9", 13), s("C9", 14)]),                     # saldo escrito como texto
]
SHEET2 = [
    row(1, [s("A1", 15)]),
    row(2, [s("A2", 1), s("B2", 2), s("C2", 3)]),
    row(3, [s("A3", 16), s("B3", 7), n("C3", 123)]),
]

NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'


def sheet(rows):
    return f'{HEAD}<worksheet {NS}><sheetData>{"".join(rows)}</sheetData></worksheet>'


FILES = {
    "[Content_Types].xml": f'''{HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>''',
    "_rels/.rels": f'''{HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="{REL}/officeDocument" Target="xl/workbook.xml"/>
</Relationships>''',
    "xl/workbook.xml": f'''{HEAD}<workbook {NS} xmlns:r="{REL}"><sheets>
<sheet name="SALDOS" sheetId="1" r:id="rId1"/>
<sheet name="OTRA" sheetId="2" r:id="rId2"/>
</sheets></workbook>''',
    "xl/_rels/workbook.xml.rels": f'''{HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="{REL}/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="{REL}/styles" Target="styles.xml"/>
<Relationship Id="rId4" Type="{REL}/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>''',
    "xl/styles.xml": f'''{HEAD}<styleSheet {NS}>
<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
</styleSheet>''',
    "xl/sharedStrings.xml": f'{HEAD}<sst {NS} uniqueCount="{len(STRINGS)}">'
    + "".join(f'<si><t xml:space="preserve">{t}</t></si>' for t in STRINGS) + "</sst>",
    "xl/worksheets/sheet1.xml": sheet(SHEET1),
    "xl/worksheets/sheet2.xml": sheet(SHEET2),
}

with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
    for name, content in FILES.items():
        # Fecha fija: el archivo sale identico en cada corrida.
        info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(info, content.encode("utf-8"))
print(f"escrito {OUT.name}: {OUT.stat().st_size} bytes")
