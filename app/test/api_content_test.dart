import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tennis_reservation/api_content.dart';
import 'package:tennis_reservation/reservation_api.dart';

class FakeApi extends ReservationApi {
  FakeApi() : super('http://localhost');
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

class RefreshApi extends ReservationApi {
  RefreshApi(this.result) : super('http://localhost');
  final Map<String, dynamic> result;
  int calls = 0;
  @override
  Future<Map<String, dynamic>> home([String? cursor]) async {
    calls++;
    if (calls == 2) throw const ApiException('refresh failed');
    return result;
  }
}

Map<String, dynamic> homeResult(String name) => {
  'facilities': [
    {'id': 'court', 'name': name},
  ],
  'openings': [],
  'slots': [],
  'facilityStates': [
    {'facilityId': 'court', 'status': 'current', 'checkedAt': null},
  ],
  'nextCursor': null,
};

void main() {
  testWidgets(
    'failed refresh hides previous slots and normal facility status',
    (tester) async {
      final result = homeResult('Court');
      result['slots'] = [
        {
          'facilityId': 'court',
          'court': 'A',
          'startsAt': 0,
          'endsAt': 1,
          'observedAt': 0,
          'reservationType': 'general',
        },
      ];
      final api = RefreshApi(result);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: HomeData(api: api)),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Court · A'), findsOneWidget);
      expect(find.text('Court · 정상'), findsOneWidget);
      await tester.ensureVisible(find.text('새로고침'));
      await tester.tap(find.text('새로고침'));
      await tester.pumpAndSettle();
      expect(find.text('refresh failed'), findsOneWidget);
      expect(find.text('Court · A'), findsNothing);
      expect(find.text('Court · 정상'), findsNothing);
      await tester.tap(find.text('다시 시도'));
      await tester.pumpAndSettle();
      expect(find.text('Court · A'), findsOneWidget);
    },
  );

  testWidgets('unknown restriction and invalid slot link use facility link', (
    tester,
  ) async {
    final api = FakeApi();
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: HomeData(api: api)),
      ),
    );
    api.loading.complete({
      'facilities': [
        {
          'id': 'court',
          'name': 'Court',
          'reservationUrl': 'https://example.test/book',
        },
      ],
      'openings': [],
      'slots': [
        {
          'facilityId': 'court',
          'court': 'A',
          'startsAt': 0,
          'endsAt': 1,
          'observedAt': 0,
          'restriction': null,
          'reservationUrl': 'javascript:bad()',
        },
      ],
      'facilityStates': [],
      'nextCursor': null,
    });
    await tester.pumpAndSettle();
    expect(find.textContaining('이용 제한: 미확인'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('booking:https://example.test/book')),
      findsOneWidget,
    );
  });
}
