import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tennis_reservation/api_content.dart';
import 'package:tennis_reservation/account_session.dart';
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

class IdentitySession implements AccountSession {
  final changes = StreamController<AccountIdentity?>.broadcast();
  @override
  Stream<AccountIdentity?> get identities => changes.stream;
  @override
  Stream<String?> get account => const Stream.empty();
  @override
  Future<void> signIn() async {}
  @override
  Future<void> signOut() async {}
}

class AccountApi extends ReservationApi {
  AccountApi(this.byIdentity) : super('http://localhost');
  final Map<AccountIdentity, FakeApi> byIdentity;
  @override
  ReservationApi forAccount(AccountIdentity identity) => byIdentity[identity]!;
}

Map<String, dynamic> homeResult(String name) => {
  'facilities': [
    {'id': 'court', 'name': name},
  ],
  'openings': [],
  'slots': [],
  'facilityStates': [
    {'facilityId': 'court', 'status': 'current', 'checkedAt': 0},
  ],
  'nextCursor': null,
};

class PagedApi extends ReservationApi {
  PagedApi(this.pages) : super('http://localhost');
  final List<Map<String, dynamic>> pages;
  int index = 0;
  final cursors = <String?>[];
  @override
  Future<Map<String, dynamic>> home([String? cursor]) async {
    cursors.add(cursor);
    return pages[index++];
  }
}

void main() {
  for (final defect in [
    'empty_cursor',
    'wrong_id',
    'wrong_time',
    'reversed',
    'unavailable',
  ]) {
    testWidgets('invalid server page is rejected: $defect', (tester) async {
      final api = FakeApi();
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: HomeData(api: api)),
        ),
      );
      api.loading.complete({
        'facilities': [
          {'id': 'a', 'name': 'A'},
        ],
        'facilityStates': [
          {'facilityId': 'a', 'status': 'current', 'checkedAt': 10},
        ],
        'openings': [],
        'slots': defect == 'empty_cursor'
            ? []
            : [
                {
                  'id': 'a' * 64,
                  'facilityId': 'a',
                  'court': 'A',
                  'startsAt': 100,
                  'endsAt': defect == 'reversed' ? 99 : 200,
                  'observedAt': 10,
                  'available': defect != 'unavailable',
                },
              ],
        'nextCursor': defect == 'reversed' || defect == 'unavailable'
            ? null
            : '${defect == 'wrong_time' ? 101 : 100}:${defect == 'wrong_id' ? 'b' * 64 : 'a' * 64}',
      });
      await tester.pumpAndSettle();
      expect(find.text('예약 정보를 확인할 수 없습니다. 다시 조회해 주세요.'), findsOneWidget);
      expect(find.text('더 보기'), findsNothing);
      expect(find.text('A · A'), findsNothing);
    });
  }
  for (final defect in [
    'slot_id',
    'observation',
    'state',
    'cursor',
    'collection',
  ]) {
    testWidgets('malformed first page fails safely: $defect', (tester) async {
      final api = FakeApi();
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: HomeData(api: api)),
        ),
      );
      api.loading.complete({
        'facilities': [
          {'id': 'a', 'name': 'A'},
        ],
        'facilityStates': [
          {
            'facilityId': 'a',
            'status': 'current',
            'checkedAt': defect == 'state' ? null : 10,
          },
        ],
        'openings': [],
        'slots': defect == 'collection'
            ? 'invalid'
            : [
                {
                  'id': defect == 'slot_id' ? null : 'slot',
                  'facilityId': 'a',
                  'court': 'A',
                  'startsAt': 0,
                  'endsAt': 1,
                  'available': true,
                  'observedAt': defect == 'observation' ? 9 : 10,
                },
              ],
        'nextCursor': defect == 'cursor' ? 'invalid' : null,
      });
      await tester.pumpAndSettle();
      expect(find.text('예약 정보를 확인할 수 없습니다. 다시 조회해 주세요.'), findsOneWidget);
      expect(find.text('A · A'), findsNothing);
      expect(find.text('더 보기'), findsNothing);
      expect(find.text('다시 시도'), findsOneWidget);
    });
  }
  testWidgets('repeated cursor is rejected without another request', (
    tester,
  ) async {
    final cursor = '0:${'a' * 64}';
    Map<String, dynamic> page() => {
      'facilities': [
        {'id': 'a', 'name': 'A'},
      ],
      'facilityStates': [
        {'facilityId': 'a', 'status': 'current', 'checkedAt': 0},
      ],
      'openings': [],
      'slots': [
        {
          'id': 'a' * 64,
          'facilityId': 'a',
          'court': 'A',
          'startsAt': 0,
          'endsAt': 1,
          'observedAt': 0,
          'available': true,
        },
      ],
      'nextCursor': cursor,
    };
    final api = PagedApi([page(), page()]);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: HomeData(api: api)),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('더 보기'));
    await tester.pumpAndSettle();
    expect(find.text('예약 정보를 확인할 수 없습니다. 다시 조회해 주세요.'), findsOneWidget);
    expect(find.text('더 보기'), findsNothing);
    expect(api.cursors, [null, cursor]);
  });
  for (final scenario in ['overlap', 'bad_time', 'bad_id', 'changed']) {
    testWidgets('cursor handling: $scenario', (tester) async {
      Map<String, dynamic> page(dynamic checked, List slots, String? cursor) =>
          {
            'facilities': [
              {'id': 'a', 'name': 'A'},
            ],
            'openings': [],
            'slots': slots,
            'facilityStates': [
              {'facilityId': 'a', 'status': 'current', 'checkedAt': checked},
            ],
            'nextCursor': cursor,
          };
      Map<String, dynamic> slot(dynamic id, String court, int observed) => {
        'id': id,
        'facilityId': 'a',
        'court': court,
        'startsAt': 0,
        'endsAt': 1,
        'available': true,
        'observedAt': observed,
        'reservationType': 'general',
      };
      final api = PagedApi([
        page(
          10,
          [slot('a' * 64, 'old', 10)],
          '0:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        ),
        page(
          scenario == 'bad_time'
              ? 'bad'
              : scenario == 'changed'
              ? 11
              : 10,
          [slot(scenario == 'bad_id' ? null : 'a' * 64, 'old', 10)],
          null,
        ),
        if (scenario == 'changed')
          page(11, [slot('2', 'before boundary', 11)], null),
      ]);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: HomeData(api: api)),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('더 보기'));
      await tester.pumpAndSettle();
      if (scenario == 'overlap') {
        expect(find.text('A · old'), findsOneWidget);
      } else {
        expect(find.text('A · old'), findsNothing);
        expect(find.text('더 보기'), findsNothing);
        expect(find.text('다시 시도'), findsOneWidget);
      }
      if (scenario == 'changed') {
        await tester.tap(find.text('다시 시도'));
        await tester.pumpAndSettle();
        expect(api.cursors, [
          null,
          '0:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          null,
        ]);
        expect(find.text('A · before boundary'), findsOneWidget);
      }
    });
  }
  for (final changedStatus in [
    'delayed',
    'open_only',
    'missing',
    'new_snapshot',
  ]) {
    testWidgets('pagination excludes old slots for $changedStatus', (
      tester,
    ) async {
      Map<String, dynamic> slot(String facility, String court, int observed) =>
          {
            'facilityId': facility,
            'id': court == 'old B' ? 'a' * 64 : '$facility-$court',
            'court': court,
            'startsAt': 0,
            'endsAt': 1,
            'available': true,
            'observedAt': observed,
            'reservationType': 'general',
          };
      Map<String, dynamic> state(String facility, String status, int checked) =>
          {'facilityId': facility, 'status': status, 'checkedAt': checked};
      final facilities = [
        {'id': 'a', 'name': 'Facility A'},
        {'id': 'b', 'name': 'Facility B'},
      ];
      final api = PagedApi([
        {
          'facilities': facilities,
          'openings': [],
          'slots': [slot('a', 'old A', 10), slot('b', 'old B', 20)],
          'facilityStates': [
            state('a', 'current', 10),
            state('b', 'current', 20),
          ],
          'nextCursor': '0:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
        {
          'facilities': facilities,
          'openings': [],
          'slots': [
            slot('b', 'new B', 20),
            if (changedStatus == 'new_snapshot') slot('a', 'new A', 11),
          ],
          'facilityStates': [
            if (changedStatus != 'missing')
              state(
                'a',
                changedStatus == 'new_snapshot' ? 'current' : changedStatus,
                changedStatus == 'new_snapshot' ? 11 : 10,
              ),
            state('b', 'current', 20),
          ],
          'nextCursor': null,
        },
      ]);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: HomeData(api: api)),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Facility A · old A'), findsOneWidget);
      await tester.ensureVisible(find.text('더 보기'));
      await tester.tap(find.text('더 보기'));
      await tester.pumpAndSettle();
      if (changedStatus == 'new_snapshot') {
        expect(find.text('시설 정보가 변경되었습니다. 다시 조회해 주세요.'), findsOneWidget);
        expect(find.text('더 보기'), findsNothing);
        expect(api.cursors, [
          null,
          '0:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        ]);
        return;
      }
      expect(find.text('Facility A · old A'), findsNothing);
      expect(find.text('Facility B · old B'), findsOneWidget);
      expect(find.text('Facility B · new B'), findsOneWidget);
    });
  }
  testWidgets('open-only facility without an opening shows its official link', (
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
          'id': 'a',
          'name': '시설 A',
          'supportMode': 'open_only',
          'reservationUrl': 'https://example.test/a',
        },
        {
          'id': 'b',
          'name': '시설 B',
          'supportMode': 'open_only',
          'reservationUrl': 'javascript:bad()',
        },
      ],
      'openings': [],
      'slots': [],
      'facilityStates': [],
      'nextCursor': null,
    });
    await tester.pumpAndSettle();
    expect(find.text('시설 A'), findsOneWidget);
    expect(find.text('시설 B'), findsOneWidget);
    expect(find.text('오픈 일정 미확인'), findsNWidgets(2));
    expect(
      find.byKey(const ValueKey('booking:https://example.test/a')),
      findsOneWidget,
    );
    expect(find.text('공식 예약 페이지'), findsOneWidget);
  });

  testWidgets(
    'missing open-only schedule remains visible alongside other data',
    (tester) async {
      final api = FakeApi();
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: HomeData(api: api)),
        ),
      );
      api.loading.complete({
        'facilities': [
          {
            'id': 'a',
            'name': '시설 A',
            'supportMode': 'open_only',
            'reservationUrl': 'https://example.test/a',
          },
          {
            'id': 'b',
            'name': '시설 B',
            'supportMode': 'open_only',
            'reservationUrl': 'https://example.test/b',
          },
          {
            'id': 'c',
            'name': '시설 C',
            'supportMode': 'official_api',
            'reservationUrl': 'https://example.test/c',
          },
        ],
        'openings': [
          {
            'facilityId': 'b',
            'reservationType': 'general',
            'opensAt': 0,
            'periodStart': '2026-01-01',
            'periodEnd': '2026-01-31',
          },
        ],
        'slots': [
          {
            'facilityId': 'c',
            'id': 'c-1',
            'court': '1',
            'startsAt': 0,
            'endsAt': 1,
            'available': true,
            'observedAt': 0,
            'reservationType': 'general',
          },
        ],
        'facilityStates': [
          {'facilityId': 'c', 'status': 'current', 'checkedAt': 0},
        ],
        'nextCursor': null,
      });
      await tester.pumpAndSettle();
      expect(find.text('시설 A'), findsOneWidget);
      expect(find.text('오픈 일정 미확인'), findsOneWidget);
      expect(find.text('시설 B · 일반'), findsOneWidget);
      expect(find.text('시설 C · 1'), findsOneWidget);
      for (final id in ['a', 'b', 'c']) {
        expect(
          find.byKey(ValueKey('booking:https://example.test/$id')),
          findsOneWidget,
        );
      }
    },
  );

  testWidgets(
    'failed refresh hides previous slots and normal facility status',
    (tester) async {
      final result = homeResult('Court');
      result['slots'] = [
        {
          'facilityId': 'court',
          'id': 'court-a',
          'court': 'A',
          'startsAt': 0,
          'endsAt': 1,
          'available': true,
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
          'id': 'court-a',
          'court': 'A',
          'startsAt': 0,
          'endsAt': 1,
          'available': true,
          'observedAt': 0,
          'restriction': null,
          'reservationUrl': 'javascript:bad()',
        },
      ],
      'facilityStates': [
        {'facilityId': 'court', 'status': 'current', 'checkedAt': 0},
      ],
      'nextCursor': null,
    });
    await tester.pumpAndSettle();
    expect(find.textContaining('이용 제한: 미확인'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('booking:https://example.test/book')),
      findsOneWidget,
    );
  });
  testWidgets(
    'home shows booking link, slot details and freshness in Korean time',
    (tester) async {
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
            'id': 'court-a',
            'court': 'A',
            'reservationType': 'resident',
            'startsAt': 0,
            'endsAt': 3600000,
            'available': true,
            'observedAt': 0,
            'price': 1000,
            'restriction': '성인',
          },
        ],
        'facilityStates': [
          {'facilityId': 'court', 'status': 'current', 'checkedAt': 0},
        ],
        'nextCursor': null,
      });
      await tester.pumpAndSettle();
      expect(find.text('공식 예약 페이지'), findsOneWidget);
      expect(find.textContaining('거주자 · 가격: 1000원'), findsOneWidget);
      expect(find.textContaining('이용 제한: 성인'), findsOneWidget);
      expect(find.textContaining('관측 시각: 1970-01-01 09:00'), findsOneWidget);
      expect(find.textContaining('마지막 확인: 1970-01-01 09:00'), findsOneWidget);
    },
  );
  testWidgets(
    'account switch discards late protected data and rejection clears it',
    (tester) async {
      final session = IdentitySession();
      addTearDown(session.changes.close);
      final oldApi = FakeApi();
      final newApi = FakeApi();
      final a = AccountIdentity(
        uid: 'a',
        token: () async => 'a',
        isCurrent: () => true,
      );
      final b = AccountIdentity(
        uid: 'a',
        token: () async => 'b',
        isCurrent: () => true,
      );
      final api = AccountApi({a: oldApi, b: newApi});
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ApiContent(session: session, api: api, home: true),
          ),
        ),
      );
      session.changes.add(a);
      await tester.pump();
      session.changes.add(b);
      await tester.pump();
      newApi.loading.complete(homeResult('B court'));
      await tester.pumpAndSettle();
      expect(find.text('B court · 정상'), findsOneWidget);
      oldApi.loading.complete(homeResult('A secret'));
      await tester.pumpAndSettle();
      expect(find.text('A secret · 정상'), findsNothing);
      b.reject('access denied');
      await tester.pump();
      expect(find.text('B court · 정상'), findsNothing);
      expect(find.text('access denied'), findsOneWidget);
    },
  );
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
    await tester.tap(find.text('예약 오픈 알림'));
    await tester.pump();
    expect(find.text('설정을 저장했습니다.'), findsNothing);
  });
}
