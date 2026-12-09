"""Independent reopen and package-preservation check for browser-written examples.

Install qa/office-requirements.txt in a development environment, then run:
python qa/verify-office.py OUTPUT_DIRECTORY
"""
from pathlib import Path
from zipfile import ZipFile
import struct
import sys
from docx import Document
from openpyxl import load_workbook
from pptx import Presentation

original = Path(__file__).resolve().parent.parent / 'harness-local/sample/office'
result = Path(sys.argv[1])


def raw_entry(path, info):
    data = path.read_bytes()
    start = info.header_offset
    name, extra = struct.unpack_from('<HH', data, start + 26)
    return data[start:start + 30 + name + extra + info.compress_size]


def preserved(name, changed):
    left, right = original / name, result / name
    with ZipFile(left) as before, ZipFile(right) as after:
        assert before.testzip() is None and after.testzip() is None
        assert set(before.namelist()) == set(after.namelist())
        for part in before.namelist():
            if part in changed:
                continue
            assert before.read(part) == after.read(part), (name, part)
            assert raw_entry(left, before.getinfo(part)) == raw_entry(right, after.getinfo(part)), (name, part, 'compressed entry changed')


doc = Document(result / 'word-demo.docx')
assert doc.paragraphs[1].text == '欢迎使用办公文件'
assert doc.paragraphs[1].runs[0].bold is True
assert doc.paragraphs[1].runs[1].italic is True
assert doc.tables[0].cell(1, 1).text == '20%'
assert doc.sections[0].header.paragraphs[0].text == '示例资料页眉'
assert len(doc.inline_shapes) == 1
preserved('word-demo.docx', {'word/document.xml'})
print('DOCX reopened: text, bold/italic, table, header and image verified; all other entries preserved')

book = load_workbook(result / 'sheet-demo.xlsx')
sheet = book['统计']
assert sheet['B2'].value == 21 and sheet['B2'].font.bold is True
assert sheet['B2'].number_format == '0.00' and sheet['B2'].fill.fgColor.rgb == 'FFCCFFCC'
assert sheet['B4'].value == '=SUM(B2:B3)*2'
assert sheet['C2'].value == '更新文字' and sheet['D5'].value == '新增单元格'
assert len(sheet._charts) == 1 and 'E1:F1' in sheet.merged_cells
assert sheet.row_dimensions[6].hidden and book['隐藏工作表'].sheet_state == 'hidden'
assert book.calculation.fullCalcOnLoad and book.calculation.forceFullCalc
preserved('sheet-demo.xlsx', {'xl/worksheets/sheet1.xml', 'xl/workbook.xml'})
print('XLSX reopened: values, formula, styles, chart, merge, hidden data and recalculation verified')

slides = Presentation(result / 'slides-demo.pptx')
assert len(slides.slides) == 2
text_box = slides.slides[0].shapes[0]
assert text_box.text == '欢迎使用办公文件'
assert text_box.text_frame.paragraphs[0].runs[0].font.bold is True
assert text_box.text_frame.paragraphs[0].runs[1].font.italic is True
assert slides.slides[0].shapes[1].table.cell(1, 1).text == '40%'
assert slides.slides[1].shapes[0].text == '第二页保持不变'
preserved('slides-demo.pptx', {'ppt/slides/slide1.xml'})
print('PPTX reopened: text, formatting, table, image, layout and untouched slide verified')

shared = result / 'shared-calc.xlsx'
if shared.exists():
    workbook = load_workbook(shared, rich_text=True)
    rich = workbook['统计']['C2'].value
    assert str(rich) == '原始更新' and str(workbook['统计']['C3'].value) == '原始文字'
    assert rich[0].font.b and rich[1].font.i
    assert workbook['统计']['B4'].value == '=SUM(B2:B3)*2'
    with ZipFile(shared) as archive:
        assert 'xl/calcChain.xml' not in archive.namelist() and archive.testzip() is None
    print('XLSX shared rich text and calculation-chain removal independently verified')
