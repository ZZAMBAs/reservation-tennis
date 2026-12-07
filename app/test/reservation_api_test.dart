import 'dart:convert';
import 'dart:io';
import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:tennis_reservation/account_session.dart';
import 'package:tennis_reservation/reservation_api.dart';

void main() {
  test(
    'a dispatched PUT can commit to the old account after sign-out',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final received = Completer<void>();
      final allowCommit = Completer<void>();
      final database = <String, dynamic>{'a': 'old', 'b': 'unchanged'};
      server.listen((request) async {
        final token = request.headers.value('authorization');
        final payload = jsonDecode(
          await utf8.decoder.bind(request).join(),
        ) as Map<String, dynamic>;
        received.complete();
        await allowCommit.future;
        if (request.method == 'PUT' && token == 'Bearer a-token') {
          database['a'] = payload['value'];
        }
        request.response.write(jsonEncode(payload));
        await request.response.close();
      });
      var signedIn = true;
      final identity = AccountIdentity(
        uid: 'a',
        token: () async => 'a-token',
        isCurrent: () => signedIn,
      );
      final api = ReservationApi(
        'http://127.0.0.1:${server.port}',
        identity: identity,
      );
      final save = api.save({'value': 'new'});
      await received.future;
      signedIn = false;
      allowCommit.complete();
      await expectLater(save, throwsA(isA<ApiException>()));
      expect(database, {'a': 'new', 'b': 'unchanged'});
    },
  );
  test(
    'a delayed token cannot send a previous account save after a switch',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      var requests = 0;
      server.listen((request) {
        requests++;
        request.response.close();
      });
      final token = Completer<String?>();
      var current = true;
      final identity = AccountIdentity(
        uid: 'a',
        token: () => token.future,
        isCurrent: () => current,
      );
      final api = ReservationApi(
        'http://127.0.0.1:${server.port}',
        identity: identity,
      );
      final save = api.save({'selections': []});
      current = false;
      token.complete('a-token');
      await expectLater(save, throwsA(isA<ApiException>()));
      expect(requests, 0);
    },
  );

  test(
    'a response from an old session is discarded after account switch',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final received = Completer<void>();
      final reply = Completer<void>();
      server.listen((request) async {
        expect(request.headers.value('authorization'), 'Bearer a-token');
        received.complete();
        await reply.future;
        request.response.write('{"private":"account-a"}');
        await request.response.close();
      });
      var current = true;
      final identity = AccountIdentity(
        uid: 'a',
        token: () async => 'a-token',
        isCurrent: () => current,
      );
      final api = ReservationApi(
        'http://127.0.0.1:${server.port}',
        identity: identity,
      );
      final result = api.home();
      await received.future;
      current = false;
      reply.complete();
      await expectLater(result, throwsA(isA<ApiException>()));
    },
  );

  for (final code in [401, 403]) {
    test(
      'HTTP $code rejects the shared session and prevents further requests',
      () async {
        final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        addTearDown(() => server.close(force: true));
        var count = 0;
        server.listen((request) async {
          count++;
          request.response.statusCode = code;
          await request.response.close();
        });
        final identity = AccountIdentity(
          uid: 'a',
          token: () async => 'token',
          isCurrent: () => true,
        );
        final api = ReservationApi(
          'http://127.0.0.1:${server.port}',
          identity: identity,
        );
        await expectLater(api.home(), throwsA(isA<ApiException>()));
        expect(identity.rejected.value, isNotNull);
        await expectLater(api.preferences(), throwsA(isA<ApiException>()));
        expect(count, 1);
      },
    );
  }
  test(
    'authenticated requests carry Firebase token and preserve preferences',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final requests = <String>[];
      server.listen((request) async {
        expect(request.headers.value('authorization'), 'Bearer test-id-token');
        requests.add('${request.method} ${request.uri}');
        if (request.method == 'PUT') {
          expect(request.headers.contentType?.mimeType, 'application/json');
          final body = jsonDecode(await utf8.decoder.bind(request).join());
          expect(body['rules'][0]['weekdays'], [6, 7]);
          request.response.write(jsonEncode(body));
        } else {
          request.response.write(jsonEncode({'slots': [], 'nextCursor': null}));
        }
        await request.response.close();
      });
      final api = ReservationApi(
        'http://127.0.0.1:${server.port}',
        identity: AccountIdentity(
          uid: 'a',
          token: () async => 'test-id-token',
          isCurrent: () => true,
        ),
      );
      await api.home('123:abc');
      final saved = await api.save({
        'selections': [],
        'rules': [
          {
            'facilityId': 'court',
            'weekdays': [6, 7],
          },
        ],
        'openAlerts': true,
        'vacancyAlerts': false,
      });
      expect(saved['rules'][0]['facilityId'], 'court');
      expect(requests, [
        'GET /v1/home?cursor=123%3Aabc',
        'PUT /v1/me/preferences',
      ]);
    },
  );
  test('authentication and server errors are distinct', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    server.listen((request) async {
      request.response.statusCode = 403;
      await request.response.close();
    });
    final api = ReservationApi(
      'http://127.0.0.1:${server.port}',
      identity: AccountIdentity(
        uid: 'a',
        token: () async => 'token',
        isCurrent: () => true,
      ),
    );
    await expectLater(
      api.preferences(),
      throwsA(
        isA<ApiException>().having(
          (e) => e.message,
          'message',
          contains('승인되지'),
        ),
      ),
    );
    final signedOut = ReservationApi(
      'http://127.0.0.1:${server.port}',
      identity: AccountIdentity(
        uid: 'a',
        token: () async => null,
        isCurrent: () => true,
      ),
    );
    await expectLater(
      signedOut.home(),
      throwsA(
        isA<ApiException>().having(
          (e) => e.message,
          'message',
          contains('로그인'),
        ),
      ),
    );
  });
}
