import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import extension, upload, vinted_auto


class PhotoTest(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(vinted_auto.router, prefix="/api")
        app.dependency_overrides[vinted_auto.require_soir] = lambda: {"sub": "u1"}
        self.http = TestClient(app)

    def test_upload_goes_to_the_user_folder_and_delete_disables(self):
        s3, save = mock.Mock(), mock.AsyncMock(return_value={})
        with mock.patch.object(upload, "_get_s3", return_value=s3), mock.patch.object(vinted_auto, "_save_settings", save):
            url = self.http.post("/api/vinted-auto/photo", files={"file": ("a.jpg", b"x", "image/jpeg")}).json()["url"]
            self.assertIn("/u1/vinted-extra.jpg?v=", url)
            self.assertEqual(s3.put_object.call_args.kwargs["Key"], "u1/vinted-extra.jpg")
            self.assertEqual(self.http.post("/api/vinted-auto/photo", files={"file": ("a.pdf", b"x", "application/pdf")}).status_code, 415)
            self.http.delete("/api/vinted-auto/photo")
            self.assertEqual(save.await_args.args[1], {"extra_image_url": ""})
