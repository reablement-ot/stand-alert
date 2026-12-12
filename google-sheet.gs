// 자리 지킴이 알람 → 구글 시트 기록용 Apps Script
// 구글 시트에서 [확장 프로그램] → [Apps Script]를 열고, 원래 있던 내용을 지운 뒤 이 파일 내용을 통째로 붙여 넣으세요.
// 그다음 [배포] → [새 배포] → 유형 '웹 앱', 실행: 나, 액세스: 모든 사용자 → 배포 → 나오는 웹 앱 URL을 앱 ⚙ 설정에 붙여 넣기.

const HEADERS = ["알람 번호", "시각", "자리", "종류", "확인까지(초)", "받은 시각"];

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const d = JSON.parse(e.postData.contents);
    const sh = getSheet_();
    const id = String(d.id || "").slice(0, 40);
    if (!id) return out_("id 없음");

    // 확인(알람 끔) 소식이면 같은 번호의 줄에 '확인까지(초)'만 채웁니다
    if (d.ackSec != null && !d.type) {
      const ids = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 1).getValues().map((r) => String(r[0]));
      const i = ids.lastIndexOf(id);
      if (i >= 0) sh.getRange(i + 2, 5).setValue(Number(d.ackSec) || 0);
      return out_("ok");
    }
    sh.appendRow([
      id,
      String(d.time || "").slice(0, 19),
      String(d.seat || "").slice(0, 20),
      String(d.type || "").slice(0, 10),
      "",
      new Date(),
    ]);
    return out_("ok");
  } catch (err) {
    return out_("오류: " + err);
  } finally {
    lock.releaseLock();
  }
}

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheets()[0];   // 첫 번째 탭에 쌓습니다
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADERS);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, HEADERS.length).setFontWeight("bold");
  }
  return sh;
}

function out_(msg) {
  return ContentService.createTextOutput(msg);
}
