import 'dart:convert';
import 'dart:io';

import 'account_session.dart';

class ApiException implements Exception {
  const ApiException(this.message);
  final String message;
}

class ReservationApi {
  ReservationApi(this.baseUrl, {HttpClient? client, this.identity})
    : _client = client ?? HttpClient();
  ReservationApi forAccount(AccountIdentity identity) =>
      ReservationApi(baseUrl, client: _client, identity: identity);
  final String baseUrl;
  final AccountIdentity? identity;
  void _checkSession() {
    if (identity?.active != true) throw const ApiException('계정 세션이 변경되었습니다.');
  }

  final HttpClient _client;

  Future<Map<String, dynamic>> request(
    String method,
    String path, {
    Map<String, dynamic>? body,
    String? cursor,
  }) async {
    _checkSession();
    final token = await identity!.token();
    _checkSession();
    if (token == null || token.isEmpty) throw const ApiException('로그인이 필요합니다.');
    final base = Uri.parse(baseUrl);
    if (base.host.isEmpty ||
        (base.scheme != 'https' &&
            !(base.scheme == 'http' &&
                (base.host == '10.0.2.2' ||
                    base.host == 'localhost' ||
                    base.host == '127.0.0.1')))) {
      throw const ApiException('API 서버 주소를 확인해 주세요.');
    }
    final uri = base
        .resolve(path)
        .replace(queryParameters: cursor == null ? null : {'cursor': cursor});
    try {
      final request = await _client
          .openUrl(method, uri)
          .timeout(const Duration(seconds: 15));
      _checkSession();
      request.followRedirects = false;
      request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
      if (body != null) {
        request.headers.contentType = ContentType.json;
        request.write(jsonEncode(body));
      }
      _checkSession();
      final response = await request.close().timeout(
        const Duration(seconds: 15),
      );
      final text = await utf8.decoder
          .bind(response)
          .join()
          .timeout(const Duration(seconds: 15));
      _checkSession();
      if (response.statusCode != 200) {
        final message = switch (response.statusCode) {
          401 => '로그인이 만료되었습니다. 다시 로그인해 주세요.',
          403 => '승인되지 않은 계정입니다.',
          400 => '설정 값을 확인해 주세요.',
          _ => '서버 요청에 실패했습니다. 다시 시도해 주세요.',
        };
        if (response.statusCode == 401 || response.statusCode == 403) {
          identity!.reject(message);
        }
        throw ApiException(message);
      }
      return jsonDecode(text) as Map<String, dynamic>;
    } on ApiException {
      rethrow;
    } catch (_) {
      throw const ApiException('서버에 연결하거나 응답을 읽지 못했습니다.');
    }
  }

  Future<Map<String, dynamic>> home([String? cursor]) =>
      request('GET', '/v1/home', cursor: cursor);
  Future<Map<String, dynamic>> facilities() => request('GET', '/v1/facilities');
  Future<Map<String, dynamic>> preferences() =>
      request('GET', '/v1/me/preferences');
  Future<Map<String, dynamic>> save(Map<String, dynamic> preferences) =>
      request('PUT', '/v1/me/preferences', body: preferences);
}
