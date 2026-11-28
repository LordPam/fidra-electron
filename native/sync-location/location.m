#import <Foundation/Foundation.h>

static void emit(NSDictionary *value) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  fwrite(data.bytes, 1, data.length, stdout); fputc('\n', stdout);
}
int main(int argc, const char *argv[]) { @autoreleasepool {
  @try {
    if (argc != 3) { emit(@{@"error":@"Expected inspect or resolve and a value"}); return 1; }
    NSString *command = [NSString stringWithUTF8String:argv[1]];
    NSString *input = [NSString stringWithUTF8String:argv[2]];
    NSError *error = nil; NSURL *url = nil;
    if ([command isEqualToString:@"resolve"]) {
      NSData *encoded = [[NSData alloc] initWithBase64EncodedString:input options:0];
      NSDictionary *saved = [NSJSONSerialization JSONObjectWithData:encoded options:0 error:nil];
      NSData *data = [saved isKindOfClass:[NSDictionary class]] ? [[NSData alloc] initWithBase64EncodedString:saved[@"bookmark"] options:0] : encoded;
      BOOL stale = NO;
      url = [NSURL URLByResolvingBookmarkData:data options:NSURLBookmarkResolutionWithoutUI|NSURLBookmarkResolutionWithoutMounting relativeToURL:nil bookmarkDataIsStale:&stale error:&error];
      NSDictionary *storedValues = [NSURL resourceValuesForKeys:@[NSURLFileResourceIdentifierKey] fromBookmarkData:data];
      id expected = storedValues[NSURLFileResourceIdentifierKey]; id actual = nil;
      [url getResourceValue:&actual forKey:NSURLFileResourceIdentifierKey error:nil];
      if (expected && ![expected isEqual:actual] && [saved[@"fileReference"] isKindOfClass:[NSString class]]) {
        url = [[NSURL URLWithString:saved[@"fileReference"]] filePathURL]; error = nil; actual = nil;
        [url getResourceValue:&actual forKey:NSURLFileResourceIdentifierKey error:&error];
      }
      if (!url || error || (expected && ![expected isEqual:actual])) { emit(@{@"error":@"The saved folder reference cannot be resolved without user interaction"}); return 0; }
    } else if ([command isEqualToString:@"inspect"]) url = [NSURL fileURLWithPath:input isDirectory:YES];
    else { emit(@{@"error":@"Unknown location operation"}); return 1; }
    NSNumber *isDirectory = nil;
    if (![url getResourceValue:&isDirectory forKey:NSURLIsDirectoryKey error:&error] || !isDirectory.boolValue) { emit(@{@"error":@"The folder is unavailable"}); return 0; }
    NSData *bookmark = [url bookmarkDataWithOptions:NSURLBookmarkCreationPreferFileIDResolution includingResourceValuesForKeys:@[NSURLFileResourceIdentifierKey] relativeToURL:nil error:&error];
    NSMutableDictionary *result = [@{@"path":url.path, @"provider":@{@"kind":@"unknown", @"detail":@"macOS does not expose another provider's registration through the general File Provider API. Cloud upload remains unverified."}} mutableCopy];
    if (bookmark && !error) {
      NSDictionary *saved = @{@"bookmark":[bookmark base64EncodedStringWithOptions:0], @"fileReference":url.fileReferenceURL.absoluteString ?: @""};
      result[@"reference"] = [[NSJSONSerialization dataWithJSONObject:saved options:0 error:nil] base64EncodedStringWithOptions:0];
    }
    emit(result); return 0;
  } @catch (NSException *exception) { emit(@{@"error":@"The native folder query failed"}); return 0; }
}}
