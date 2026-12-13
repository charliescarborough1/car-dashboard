/** Harness self-test: SpreadsheetApp round trips. */
function sheetRoundTrip() {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.insertSheet('Data');
  const when = new Date('2026-12-13T14:00:00Z');
  sh.getRange(1, 1, 2, 5).setValues([['Hour', 'Car', 'Odo', 'Calc', 'Token'], [when, 'Fusion', 52520.5, '=C2*2', '1001']]);
  sh.setFrozenRows(1);
  sh.getRange('A2:A').setNumberFormat('yyyy-mm-dd hh:mm');
  const back = sh.getDataRange().getValues();
  return {
    isDate: back[1][0] instanceof Date,
    sameTime: back[1][0].getTime() === when.getTime(),
    formulaCellValue: back[1][3],
    formula: sh.getRange('D2').getFormula(),
    token: back[1][4],
    isArray: back instanceof Array,
    lastRow: sh.getLastRow(),
    lastCol: sh.getLastColumn(),
    a1: sh.getRange(2, 1, 1, 5).getA1Notation(),
    display: sh.getRange('A2').getDisplayValue(),
    frozen: sh.getFrozenRows(),
  };
}

function setValuesWrongRows() { SpreadsheetApp.getActive().getSheets()[0].getRange(1, 1, 2, 2).setValues([[1, 2]]); }
function setValuesWrongCols() { SpreadsheetApp.getActive().getSheets()[0].getRange(1, 1, 1, 3).setValues([[1, 2]]); }
function vmSeesErrorClass() { try { setValuesWrongRows(); return 'no throw'; } catch (e) { return e instanceof Error; } }

function writePastMaxRows() {
  const sh = SpreadsheetApp.getActive().getSheets()[0];
  sh.getRange(sh.getMaxRows() + 1, 1).setValue('x');
}

function growAndWrite() {
  const sh = SpreadsheetApp.getActive().getSheets()[0];
  const max = sh.getMaxRows();
  sh.insertRowsAfter(max, 5);
  sh.getRange(max + 5, 1).setValue('bottom');
  return { max: sh.getMaxRows(), last: sh.getLastRow() };
}

function tabsAndUi() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.insertSheet('B');
  ss.insertSheet('A', 0);
  ss.setActiveSheet(ss.getSheetByName('B'));
  ss.moveActiveSheet(1);
  ss.deleteSheet(ss.getSheetByName('Sheet1'));
  const ui = SpreadsheetApp.getUi();
  ui.alert('Setup', 'All done', ui.ButtonSet.OK);
  ui.createMenu('Car Dashboard').addItem('Run collect now', 'collect').addSeparator().addItem('Setup', 'setup').addToUi();
  ss.toast('hi', 'Car Dashboard', 5);
  return ss.getSheets().map(function (s) { return s.getName() + '@' + s.getIndex(); });
}

function useMissingMethod() { SpreadsheetApp.getActive().getSheets()[0].createDeveloperMetadataFinder(); }
