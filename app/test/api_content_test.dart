import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tennis_reservation/api_content.dart';
import 'package:tennis_reservation/reservation_api.dart';

class FakeApi extends ReservationApi {
  FakeApi() : super('http://localhost', () async => 'token');
  final loading = Completer<Map<String, dynamic>>();
  Map<String, dynamic>? saved;
  @override
  Future<Map<String, dynamic>> home([String? cursor]) => loading.future;
  @override
  Future<Map<String, dynamic>> facilities() async => {
    'facilities': [
      {
        'id': 'court',
        'name': '테스트 시설',
        'reservationTypes': ['general'],
      },
    ],
  };
  @override
  Future<Map<String, dynamic>> preferences() async => {
    'selections': [
      {
        'facilityId': 'court',
        'types': ['general'],
      },
    ],
    'rules': [
      {
        'facilityId': 'court',
        'weekdays': [6],
      },
    ],
    'openAlerts': false,
    'vacancyAlerts': false,
  };
  @override
  Future<Map<String, dynamic>> save(Map<String, dynamic> value) async {
    saved = value;
    return value;
  }
}

void main() {
  testWidgets('home shows loading, facility status and empty data', (
    tester,
  ) async {
    final api = FakeApi();
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: HomeData(api: api)),
      ),
    );
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    api.loading.complete({
      'facilities': [
        {'id': 'court', 'name': '테스트 시설'},
      ],
      'openings': [],
      'slots': [],
      'facilityStates': [
        {'facilityId': 'court', 'status': 'delayed', 'checkedAt': null},
      ],
      'nextCursor': null,
    });
    await tester.pumpAndSettle();
    expect(find.text('표시할 예약 정보가 없습니다.'), findsOneWidget);
    expect(find.text('테스트 시설 · 조회 지연'), findsOneWidget);
  });
  testWidgets('saving alert setting preserves existing rules', (tester) async {
    final api = FakeApi();
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(child: PreferencesData(api: api)),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('예약 오픈 알림'));
    await tester.ensureVisible(find.text('설정 저장'));
    await tester.tap(find.text('설정 저장'));
    await tester.pumpAndSettle();
    expect(api.saved!['openAlerts'], true);
    expect(api.saved!['rules'][0]['weekdays'], [6]);
    expect(find.text('설정을 저장했습니다.'), findsOneWidget);
  });
}
