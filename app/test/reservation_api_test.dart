import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:tennis_reservation/reservation_api.dart';

void main() {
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
        () async => 'test-id-token',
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
      () async => 'token',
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
      () async => null,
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
