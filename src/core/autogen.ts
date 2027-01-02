/**
 * 自動生成エンジンの公開ファサード。
 * 実装は配線生成（autogenTrack.ts）・資源タイムライン（autogenTimeline.ts）・ダイヤ生成（autogenTimetable.ts）へ分離。
 */
export { autoGenerateTrackNetwork, type TrackAutogenOptions } from "./autogenTrack";
export { autoGenerateTimetable, type TimetableAutogenOptions } from "./autogenTimetable";
